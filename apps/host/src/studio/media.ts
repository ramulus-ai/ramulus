import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { StudioFrameRate } from "@ramulus/core";

const execute = promisify(execFile);

export interface MediaJob {
  cwd: string;
  signal: AbortSignal | undefined;
}

// Imported files are regular, Host-authorized local assets. In particular, do
// not let playlist or concat demuxers make nested file or network requests.
export const fileInput = [
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "mov,matroska,avi,mp4,wav,mp3,flac,ogg,mpegts,aac",
];

async function run(
  command: "ffmpeg" | "ffprobe",
  args: string[],
  { cwd, signal }: MediaJob,
  timeout: number,
  maxBuffer = 2 * 1024 * 1024,
) {
  signal?.throwIfAborted();
  try {
    return await execute(command, args, {
      signal,
      cwd,
      timeout,
      maxBuffer,
      windowsHide: true,
      killSignal: "SIGKILL",
    });
  } catch (e) {
    signal?.throwIfAborted();
    // Never expose source paths, arbitrary metadata or filter arguments in
    // errors that can cross the Host boundary.
    throw new Error(
      (e as NodeJS.ErrnoException).code === "ENOENT" ? `studio_${command}_unavailable` : `studio_${command}_failed`,
      { cause: e },
    );
  }
}

export async function mediaTools() {
  const job = { cwd: process.cwd(), signal: undefined };
  return Promise.all([
    run("ffmpeg", ["-hide_banner", "-encoders"], job, 5000),
    run("ffmpeg", ["-hide_banner", "-filters"], job, 5000),
    run("ffmpeg", ["-hide_banner", "-muxers"], job, 5000),
    run("ffprobe", ["-version"], job, 5000),
  ]);
}

export function encode(job: MediaJob, args: string[], verbose = false) {
  return run(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostdin",
      "-nostats",
      "-xerror",
      "-v",
      verbose ? "info" : "error",
      "-y",
      "-filter_complex_threads",
      "2",
      "-filter_threads",
      "2",
      ...args,
    ],
    job,
    30 * 60_000,
  );
}

// A camera can deliver a burst after a late frame. Rounding those packets
// straight to the export clock discards distinct pictures in the same slot.
// Hold the timeline cadence while the camera can supply it. Limit changes
// to one frame around the original PTS so they cannot accumulate over time.
function cameraTiming(fps: StudioFrameRate) {
  const ordered = "eq(PREV_INPTS,PREV_INDTS)*eq(PTS,DTS)*eq(NEXT_PTS,NEXT_DTS)";
  const interior = "gt(N,0)*gt(PTS,PREV_INPTS)*gt(NEXT_PTS,PTS)";
  const limit = `1/(${fps}*TB)`;
  const average = "(PREV_INPTS+PTS+NEXT_PTS)/3";
  // A 30 fps camera on a 60 fps project (or a slower device) must not
  // alternate a short frame with a long one. Use local smoothing instead.
  const onPace = `lte(abs((PTS-STARTPTS)*TB*${fps}-N),N*0.08)`;
  const slot = `(PREV_OUTPTS+${limit})`;
  const follow = `${onPace}*lte(abs(${slot}-PTS),${limit})*lt(${slot},NEXT_PTS)`;
  const target = `if(${follow},${slot},${average})`;
  const smooth = `clip(${target},max(PREV_OUTPTS+1,PTS-${limit}),min(NEXT_PTS-1,PTS+${limit}))`;
  // Keep both ends and reordered pictures intact. setts=ts alone would
  // collapse PTS onto DTS for H.264 streams with B-frames.
  const apply = `${ordered}*${interior}`;
  return `setts=pts='if(${apply},${smooth},PTS)':dts='if(${apply},${smooth},DTS)'`;
}

export async function remuxCamera(job: MediaJob, path: string, final: string, fps: StudioFrameRate) {
  const copy = [...fileInput, "-i", path, "-map", "0:v:0", "-c", "copy"];
  if (path.endsWith(".mp4")) {
    try {
      await encode(job, [...copy, "-bsf:v", cameraTiming(fps), final]);
      return;
    } catch (error) {
      // Older FFmpeg builds may lack setts or its lookahead variables.
      // Keep the original stream-copy path usable on those Hosts.
      if (!(error instanceof Error) || error.message !== "studio_ffmpeg_failed") throw error;
    }
  }
  await encode(job, [...copy, final]);
}

interface Stream {
  codec_type: string;
  codec_name: string;
  avg_frame_rate?: string;
  width?: number;
  height?: number;
  duration?: string;
  side_data_list?: { rotation?: number }[];
}

// Packet presentation times, unlike the average frame rate, preserve a
// desktop recording's long holds. A seek can return an earlier keyframe.
// Map each in-point to its actual displayed picture before resampling.
export async function coverPictures(job: MediaJob, path: string, points: readonly number[], durationMs: number) {
  if (!isAbsolute(path)) throw new Error("studio_invalid_path");
  const { stdout } = await run(
    "ffprobe",
    [
      "-v",
      "error",
      ...fileInput,
      "-select_streams",
      "v:0",
      "-show_entries",
      "packet=pts_time:format=start_time",
      "-of",
      "default=nw=1",
      path,
    ],
    job,
    90_000,
    16 * 1024 * 1024,
  );
  const first = /^start_time=(-?\d+(?:\.\d+)?)$/m.exec(stdout);
  const origin = Number(first?.[1]);
  if (!Number.isFinite(origin)) throw new Error("studio_invalid_media");
  // B-frames arrive out of presentation order. Track the nearest PTS on
  // each side of every boundary with memory proportional to the mask count.
  const boundaries = [...points].sort((a, b) => a - b);
  const preceding = boundaries.map(() => 0),
    following = boundaries.map(() => durationMs);
  let frames = 0;
  for (const m of stdout.matchAll(/^pts_time=([^\r\n]*)/gm)) {
    const timestamp = (Number(m[1]) - origin) * 1000;
    if (!m[1] || !Number.isFinite(timestamp)) throw new Error("studio_invalid_media");
    frames++;
    let l = 0,
      r = boundaries.length;
    while (l < r) {
      const mid = (l + r) >>> 1;
      if ((boundaries[mid] ?? 0) < timestamp) l = mid + 1;
      else r = mid;
    }
    if (l < preceding.length) preceding[l] = Math.max(preceding[l] ?? 0, timestamp);
    const j = boundaries[l] === timestamp ? l : l - 1;
    if (j >= 0) following[j] = Math.min(following[j] ?? durationMs, timestamp);
  }
  if (!frames) throw new Error("studio_invalid_media");
  for (let i = boundaries.length - 2; i >= 0; --i) {
    following[i] = Math.min(following[i] ?? durationMs, following[i + 1] ?? durationMs);
  }
  let previous = 0;
  // ffprobe reports microseconds. Snap rounded packet edges back to an
  // exact editing frame to avoid redacting an unrelated adjacent picture.
  const exact = (ms: number) => {
    const near = (Math.round((ms * 120) / 1000) * 1000) / 120;
    return Math.abs(near - ms) <= 0.00051 ? near : ms;
  };
  return boundaries.map((ms, i) => {
    previous = Math.max(previous, preceding[i] ?? 0);
    return { ms, before: Math.min(ms, exact(previous)), after: Math.max(ms, exact(following[i] ?? durationMs)) };
  });
}

export async function probe(job: MediaJob, path: string) {
  if (!isAbsolute(path)) throw new Error("studio_invalid_path");
  const { stdout } = await run(
    "ffprobe",
    [
      "-v",
      "error",
      ...fileInput,
      "-show_entries",
      "stream=codec_type,codec_name,width,height,duration,avg_frame_rate:stream_side_data=rotation:format=duration,format_name:format_tags=major_brand",
      "-of",
      "json",
      path,
    ],
    job,
    30_000,
  );
  const { streams, format } = JSON.parse(stdout) as {
    streams: Stream[];
    format: { duration?: string; format_name?: string; tags?: { major_brand?: string } };
  };
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  const durationMs = Math.round(Number(format?.duration ?? video?.duration ?? audio?.duration) * 1000);
  const rotation = video?.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? 0;
  const width = (rotation % 180 ? video?.height : video?.width) ?? 0;
  const height = (rotation % 180 ? video?.width : video?.height) ?? 0;
  if (
    !Number.isSafeInteger(durationMs) ||
    durationMs < 1 ||
    durationMs > 24 * 3600_000 ||
    width * height > 80_000_000 ||
    (video && (width < 2 || height < 2))
  )
    throw new Error("studio_invalid_media");
  return { durationMs, width, height, video, audio, format, streamCount: streams.length };
}

// A longer audio stream in an imported movie must not reserve an empty
// split panel. Some remuxed WebM files only carry a container duration.
export function cameraVideoDuration(track: Awaited<ReturnType<typeof probe>>) {
  const ms = Math.round(Number(track.video?.duration) * 1000);
  return Number.isSafeInteger(ms) && ms > 0 ? Math.min(ms, track.durationMs) : track.durationMs;
}

export async function waveform(job: MediaJob, path: string, durationMs: number) {
  const samples = Math.max(1, Math.ceil((durationMs * 16) / 512));
  const { stdout } = await encode(job, [
    ...fileInput,
    "-i",
    path,
    "-map",
    "0:a:0",
    "-af",
    `aformat=channel_layouts=mono,aresample=16000,asetnsamples=n=${samples}:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level,ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-`,
    "-f",
    "null",
    "-",
  ]);
  return Array.from(stdout.matchAll(/Peak_level=([^\s]+)/g), (m) => {
    const level = Number(m[1]);
    return Number.isFinite(level) ? Math.min(1, Math.round(1000 * 10 ** (level / 20)) / 1000) : 0;
  });
}

// Decode each independently recoverable camera boundary with its own initialization.
// The first displayed frame and final packet end must agree with the capture clock.
export async function checkCameraFragment(job: MediaJob, path: string, startMs: number, endMs: number) {
  const { stdout } = await run(
    "ffprobe",
    [
      "-v",
      "error",
      ...fileInput,
      "-show_entries",
      "stream=codec_type,codec_name,width,height:packet=pts_time,duration_time,flags",
      "-of",
      "json",
      path,
    ],
    job,
    15_000,
  );
  const { streams, packets = [] } = JSON.parse(stdout) as {
    streams: Stream[];
    packets?: { pts_time: string; duration_time?: string; flags: string }[];
  };
  const stream = streams[0];
  if (
    streams.length !== 1 ||
    stream?.codec_type !== "video" ||
    stream.codec_name !== "h264" ||
    (stream.width ?? 0) * (stream.height ?? 0) > 16_777_216
  )
    throw new Error("studio_camera_invalid");
  if (!endMs && !packets.length) return;
  if (!packets[0]?.flags.includes("K") || packets.length > 1201 || !endMs) throw new Error("studio_camera_invalid");
  const times = packets.map((p) => Number(p.pts_time) * 1000);
  const begin = Math.min(...times);
  const last = Math.max(...times);
  const end = last + Number(packets[times.indexOf(last)]?.duration_time ?? 0) * 1000;
  if (!Number.isFinite(begin + end) || Math.abs(begin - startMs) > 3 || last >= endMs + 1 || Math.abs(end - endMs) > 80)
    throw new Error("studio_camera_invalid");
  await decodeScreen(job, path);
}

export async function decodeScreen(job: MediaJob, path: string) {
  await encode(job, [...fileInput, "-threads", "2", "-i", path, "-map", "0:v:0", "-f", "null", "-"]);
}

export async function checkCameraTools(job: MediaJob) {
  for (const binary of ["ffprobe", "ffmpeg"] as const) await run(binary, ["-version"], job, 5000);
}
