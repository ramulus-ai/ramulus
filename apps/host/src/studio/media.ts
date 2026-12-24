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

async function run(command: "ffmpeg" | "ffprobe", args: string[], { cwd, signal }: MediaJob, timeout: number) {
  signal?.throwIfAborted();
  try {
    return await execute(command, args, {
      signal,
      cwd,
      timeout,
      maxBuffer: 2 * 1024 * 1024,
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

export async function probe(job: MediaJob, path: string) {
  if (!isAbsolute(path)) throw new Error("studio_invalid_path");
  const { stdout } = await run(
    "ffprobe",
    [
      "-v",
      "error",
      ...fileInput,
      "-show_entries",
      "stream=codec_type,codec_name,width,height,duration,avg_frame_rate:stream_side_data=rotation:format=duration",
      "-of",
      "json",
      path,
    ],
    job,
    30_000,
  );
  const { streams, format } = JSON.parse(stdout) as { streams: Stream[]; format: { duration?: string } };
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
  return { durationMs, width, height, video, audio };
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
