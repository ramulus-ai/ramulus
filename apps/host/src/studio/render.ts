import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type StudioDelivery,
  type StudioOutputCapabilities,
  type StudioProject,
  StudioTake,
  StudioTimeline,
  studioAudio,
  studioCameraCoverage,
  studioCameraSections,
  studioCameraSquare,
  studioCoverPoints,
  studioEffectSpans,
  studioGifTicks,
  studioOutputIssue,
  studioOutputPlan,
  studioPictureTimeline,
  studioTimelineValid,
} from "@ramulus/core";
import { audioSamples, fitAudio, programmeAudio } from "./audio.ts";
import { compose, type Plan, type Segment } from "./compose.ts";
import { captionCues, captionTrack, paintCaptions, srt } from "./layers.ts";
import { cameraVideoDuration, coverPictures, encode, fileInput, probe, waveform } from "./media.ts";
import { decodedFrames, inspectGif, studioOutputCapabilities } from "./output.ts";
import { readPointer } from "./pointer.ts";
import { readStudioWallpaper } from "./wallpaper.ts";

interface Request {
  speech?: StudioProject["speech"];
  takes: StudioTake[];
  audioFiles?: ReadonlyMap<string, string> | undefined;
  timeline: StudioTimeline;
  outputDir: string;
  projectVersion?: number;
  deliveryVersion?: number;
  warnings?: readonly string[];
  capabilities?: StudioOutputCapabilities;
  onProgress?: (phase: "render" | "checking") => Promise<void>;
  signal?: AbortSignal | undefined;
}
type Outputs = Omit<NonNullable<StudioProject["outputs"]>, "delivery">;

export async function inspectStudio(
  path: string,
  signal?: AbortSignal,
): Promise<
  Pick<StudioTake, "durationMs" | "width" | "height" | "hasAudio" | "waveform"> & { sourceFps: StudioTimeline["fps"] }
> {
  const job = { cwd: dirname(path), signal };
  const { durationMs, width, height, video, audio } = await probe(job, path);
  if (!video) throw new Error("studio_missing_screen");
  // A variable-rate source can report a very high time base as r_frame_rate.
  // Use the measured average, including common 59.94 and 119.88 fps sources.
  const [frames, seconds] = (video.avg_frame_rate ?? "").split("/");
  const rate = Number(frames) / Number(seconds);
  return {
    sourceFps: Number.isFinite(rate) && rate >= 90 ? 120 : Number.isFinite(rate) && rate >= 45 ? 60 : 30,
    durationMs,
    width,
    height,
    hasAudio: !!audio,
    ...(audio ? { waveform: await waveform(job, path, durationMs) } : {}),
  };
}

export function planSegments(
  cwd: string,
  timeline: StudioTimeline,
  takes: StudioTake[],
  speech?: StudioProject["speech"],
) {
  const captions = captionTrack(cwd, timeline, speech);
  const byId = new Map(takes.map((t) => [t.id, t]));
  // Quantize cumulative time, never the individual clip lengths. A long list
  // of non-integer frame cuts should still finish within half a frame.
  let elapsedMs = 0;
  const { fps } = timeline;
  let prior = 0;
  const sections = timeline.clips.flatMap((clip, index) => {
    const parts = studioCameraSections(clip, fps, prior, byId.get(clip.take));
    const firstFrame = Math.round((prior * fps) / 1000);
    const startMs = prior;
    prior += (clip.endMs - clip.startMs) / clip.rate;
    // Camera sections only divide the picture. Round the cumulative audio
    // clock to samples independently, so a cut cannot skip or repeat speech.
    const samples = audioSamples(prior) - audioSamples(startMs);
    return parts.map((part, section) => ({
      clip: part,
      authored: clip,
      clipIndex: index,
      firstFrame,
      audio: section === 0 && samples > 0 ? { clip, startMs, samples, file: `audio${index}.mov` } : undefined,
    }));
  });
  return sections.map(({ clip, authored, clipIndex, firstFrame, audio }, i): Segment => {
    const take = byId.get(clip.take);
    if (!take) throw new Error("studio_unknown_take");
    const startFrame = Math.round((elapsedMs * fps) / 1000);
    elapsedMs += (clip.endMs - clip.startMs) / clip.rate;
    const endFrame = Math.round((elapsedMs * fps) / 1000);
    if (endFrame <= startFrame) throw new Error("studio_clip_too_short");
    const startMs = Math.round((startFrame * 1000) / fps);
    const cards = captions(clip, startFrame, endFrame);
    return {
      clip,
      take,
      startMs,
      ...(audio && { audio }),
      frames: endFrame - startFrame,
      cards,
      file: `part${i}.mov`,
      authored,
      clipIndex,
      frameOffset: startFrame - firstFrame,
    };
  });
}

// Keep the source-time sampling and H.264 prediction context continuous
// across cuts that only introduced a second editable id. A part may join
// only when every effect on either side spans the boundary unchanged.
function continuousTimeline(t: StudioTimeline, takes: StudioTake[]): StudioTimeline {
  if (!t.effects || t.clips.length < 2 || takes.some((take) => take.camera)) return t;
  const membership = new Map<string, string[]>();
  for (const effect of t.effects) {
    for (const part of effect.parts) {
      const ids = membership.get(part.clipId) ?? [];
      ids.push(effect.id);
      membership.set(part.clipId, ids);
    }
  }
  const aliases = new Map<string, string>();
  const clips: StudioTimeline["clips"] = [];
  for (const clip of t.clips) {
    const prior = clips.at(-1);
    if (
      prior &&
      prior.endMs === clip.startMs &&
      !clip.cameraCues &&
      !clip.showShortcuts &&
      !clip.caption &&
      isDeepStrictEqual(membership.get(prior.id), membership.get(clip.id)) &&
      isDeepStrictEqual({ ...prior, id: clip.id, startMs: clip.startMs, endMs: clip.endMs }, clip)
    ) {
      aliases.set(clip.id, prior.id);
      clips[clips.length - 1] = { ...prior, endMs: clip.endMs };
    } else clips.push(clip);
  }
  if (!aliases.size) return t;
  const effects = t.effects.map((effect) => {
    const parts: typeof effect.parts = [];
    for (const part of effect.parts) {
      const clipId = aliases.get(part.clipId) ?? part.clipId;
      const prior = parts.at(-1);
      if (prior?.clipId === clipId) prior.toMs = part.toMs;
      else parts.push({ ...part, clipId });
    }
    return { ...effect, parts };
  });
  return StudioTimeline.parse({ ...t, clips, effects });
}

type PreparedPlan = Plan & { cutList: Segment[] };

async function prepare(request: Request, cwd: string): Promise<PreparedPlan> {
  const takes = request.takes.map((t) => StudioTake.parse(t));
  const authored = StudioTimeline.parse(request.timeline);
  if (!studioTimelineValid(authored, takes)) throw new Error("studio_invalid_timeline");
  // Validate the author's cuts (including sub-frame clips) and preserve their report.
  const cutList = planSegments(cwd, authored, takes, request.speech);
  const timeline = continuousTimeline(authored, takes);
  const segments = timeline === authored ? cutList : planSegments(cwd, timeline, takes, request.speech);
  const first = segments[0];
  if (!first) throw new Error("studio_empty_timeline");
  const output = studioOutputPlan(timeline, first.take);
  const issue = studioOutputIssue(output, request.capabilities ?? (await studioOutputCapabilities()), true);
  if (issue) throw new Error(issue);
  const plan: PreparedPlan = {
    cutList,
    output,
    cwd,
    signal: request.signal,
    audioFiles: request.audioFiles,
    timeline,
    ...(timeline.format === "gif" && {
      gifRanges: new Map(studioEffectSpans(timeline).map((s) => [s.effect.id, s])),
    }),
    segments,
    canvas: { x: 0, y: 0, ...output.canvas },
    warnings: new Set(request.warnings),
    layers: new Set(),
    tracks: new Map(),
  };
  if (output.upscaled) plan.warnings.add("studio_upscaled");
  if (timeline.wallpaper)
    plan.wallpaper = await readStudioWallpaper(
      plan,
      timeline.wallpaper,
      plan.canvas.w,
      plan.canvas.h,
      timeline.wallpaperBlur,
    );
  for (const take of new Set(segments.map((s) => s.take))) {
    if (
      take.cursorEmbedded !== false &&
      ((timeline.cursorScale ?? 1) !== 1 ||
        (timeline.cursorStyle ?? "classic") !== "classic" ||
        timeline.cursorSmooth === false ||
        timeline.cursorHideIdle !== undefined)
    )
      plan.warnings.add("cursor_embedded");
    for (const path of [take.screen, take.mic, take.system, take.camera]) {
      if (path !== undefined && (!isAbsolute(path) || !(await stat(path).catch(() => null))?.isFile()))
        throw new Error("studio_invalid_path");
    }
    // A workspace file may have changed since import. Recheck the selected
    // streams before composing any segment, including replacements whose
    // first frame would otherwise be extended by the compositor.
    const source = await probe(plan, take.screen);
    if (
      !source.video ||
      source.width !== take.width ||
      source.height !== take.height ||
      (take.hasAudio && !source.audio && !take.mic) ||
      segments.some((s) => s.take.id === take.id && s.clip.endMs > source.durationMs)
    )
      throw new Error("studio_invalid_media");
    const points = studioCoverPoints(timeline, take.id);
    if (points.length) {
      const windows = await coverPictures(plan, take.screen, points, source.durationMs);
      plan.timeline = studioPictureTimeline(plan.timeline, take.id, windows);
    }
    for (const path of [take.mic, take.system]) {
      if (path && !(await probe(plan, path)).audio) throw new Error("studio_invalid_media");
    }
    if (take.camera) {
      const track = await probe(plan, take.camera);
      const { video, width, height } = track;
      if (!video || (take.cameraDurationMs !== undefined && cameraVideoDuration(track) < take.cameraDurationMs))
        throw new Error("studio_invalid_media");
      for (const segment of segments) {
        const camera = segment.clip.camera;
        if (segment.take === take && camera?.layout === "cutout")
          segment.cameraSquare = studioCameraSquare(width, height, camera.crop);
      }
    }
    if (take.events) {
      if (!isAbsolute(take.events)) throw new Error("studio_invalid_path");
      try {
        plan.tracks.set(take.id, await readPointer(take.events));
      } catch {
        plan.warnings.add("clicks_unavailable");
      }
    }
    if (!plan.tracks.get(take.id)?.some((e) => e.kind !== "leave")) {
      if (take.cursorEmbedded === false) plan.warnings.add("cursor_unavailable");
      if (timeline.clickSound || (timeline.clickEffect && timeline.clickEffect !== "none"))
        plan.warnings.add("clicks_unavailable");
    }
  }
  return plan;
}

const NORMALIZE = "loudnorm=I=-16:TP=-1.5:LRA=11";

async function joinSegments(plan: Plan) {
  const list = plan.segments
    .map(({ file, frames }) => `file '${file}'\nduration ${frames / plan.timeline.fps}`)
    .join("\n");
  await writeFile(join(plan.cwd, "parts.ffconcat"), list);
  const sound = plan.segments.flatMap(({ audio }) => (audio ? [`file '${audio.file}'`] : []));
  await writeFile(join(plan.cwd, "audio.ffconcat"), sound.join("\n"));
  const input = (file: string) => ["-f", "concat", "-safe", "1", "-protocol_whitelist", "file", "-i", file];
  // Rebuild PCM timestamps from the sample count. Only the very end of the
  // programme is fitted to video frames, identically in both loudness passes.
  const frames = plan.segments.reduce((n, section) => n + section.frames, 0);
  const align = fitAudio((frames * studioAudio.sampleRate) / plan.timeline.fps);
  const audio = [align];
  if (plan.timeline.normalize !== false) {
    // The short-clip path in loudnorm can produce non-finite samples on
    // digital silence. Measure first and leave an ungated signal untouched.
    const { stderr } = await encode(
      plan,
      [
        ...input("audio.ffconcat"),
        ...programmeAudio(plan.timeline, 0, `${align},${NORMALIZE}:print_format=json`),
        "-f",
        "null",
        "-",
      ],
      true,
    );
    const values = Object.fromEntries(
      Array.from(stderr.matchAll(/"([a-z_]+)"\s*:\s*"([^"]+)"/g), (m) => [m[1], Number(m[2])]),
    );
    const read = (key: string) => values[key];
    const i = read("input_i"),
      tp = read("input_tp"),
      lra = read("input_lra"),
      threshold = read("input_thresh"),
      offset = read("target_offset");
    if ([i, tp, lra, threshold, offset].every(Number.isFinite)) {
      audio.push(
        `${NORMALIZE}:measured_I=${i}:measured_TP=${tp}:measured_LRA=${lra}:measured_thresh=${threshold}:offset=${offset}:linear=true`,
      );
    }
  }
  await encode(plan, [
    ...input("parts.ffconcat"),
    ...input("audio.ffconcat"),
    "-map",
    "0:v:0",
    ...programmeAudio(plan.timeline, 1, audio.join(",")),
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-ar",
    String(studioAudio.sampleRate),
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    "master.mp4",
  ]);
}

const blackCheck = ["-vf", "blackdetect=d=0.5:pic_th=0.98", "-fps_mode", "passthrough"];
const countFrames = ["-progress", "pipe:1", "-stats_period", "3600"];
const gifInput = ["-protocol_whitelist", "file", "-format_whitelist", "gif", "-ignore_loop", "1"];

function blackIntervals(plan: Plan, stderr: string) {
  const intervals = Array.from(stderr.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g), (m) => [
    Number(m[1]),
    Number(m[2]),
  ]);
  if (intervals.length) plan.warnings.add("black_intervals");
  return intervals;
}

async function reviewGif(plan: Plan, master: string) {
  const { width, height, frames, durationMs } = plan.output.effective;
  const info = await inspectGif(master, plan.signal);
  if (info.width !== width || info.height !== height || info.frames !== frames || info.durationMs !== durationMs)
    throw new Error("studio_invalid_master");
  const { stdout, stderr } = await encode(
    plan,
    [...countFrames, ...gifInput, "-i", master, ...blackCheck, "-f", "null", "-"],
    true,
  );
  if (decodedFrames(stdout) !== info.frames) throw new Error("studio_invalid_master");
  plan.warnings.add("gif_no_audio");
  return {
    ...info,
    format: "gif" as const,
    videoCodec: "gif",
    audio: false,
    audioCodec: null,
    expectedMs: durationMs,
    blackFrames: blackIntervals(plan, stderr),
  };
}

async function reviewMp4(plan: Plan, master: string, outputs: Outputs) {
  const { durationMs, width, height, audio, video, format, streamCount } = await probe(plan, master);
  const expected = plan.output.effective;
  const [numerator, denominator] = (video?.avg_frame_rate ?? "").split("/");
  const fps = Number(numerator) / Number(denominator);
  const skew = Math.round((Number(audio?.duration) - Number(video?.duration)) * 1000);
  if (
    !format?.format_name?.split(",").includes("mp4") ||
    !["isom", "mp41", "mp42"].includes(format.tags?.major_brand ?? "") ||
    streamCount !== 2 ||
    video?.codec_name !== "h264" ||
    audio?.codec_name !== "aac" ||
    width !== expected.width ||
    height !== expected.height ||
    !Number.isFinite(fps) ||
    Math.abs(fps - expected.fps) > 0.01 ||
    !Number.isFinite(skew) ||
    Math.abs(skew) > 80 ||
    Math.abs(Number(video.duration) * 1000 - expected.durationMs) > 2 ||
    Math.abs(durationMs - expected.durationMs) > 80
  )
    throw new Error("studio_invalid_master");
  const { stdout, stderr } = await checkAndPreview(plan, master, durationMs, outputs);
  const frames = decodedFrames(stdout);
  const bytes = (await stat(master)).size;
  if (frames !== expected.frames || bytes <= 0) throw new Error("studio_invalid_master");
  const loudness = stderr.match(/"input_i"\s*:\s*"([^"]+)"/)?.[1];
  const peak = stderr.match(/"input_tp"\s*:\s*"([^"]+)"/)?.[1];
  if (
    !loudness ||
    !peak ||
    (loudness !== "-inf" && !Number.isFinite(Number(loudness))) ||
    (peak !== "-inf" && !Number.isFinite(Number(peak)))
  )
    throw new Error("studio_invalid_master");
  if (loudness === "-inf") {
    plan.warnings.add("silent_audio");
    if (plan.timeline.format !== "gif")
      plan.warnings.add(
        plan.segments.some((s) => s.audio?.status === "audible")
          ? "unexpected_silence"
          : plan.segments.some((s) => s.audio?.status === "muted")
            ? "muted_audio"
            : "no_audio_source",
      );
  } else if (plan.timeline.normalize !== false && (Math.abs(Number(loudness) + 16) > 1 || Number(peak) > -1))
    plan.warnings.add("check_loudness");
  return {
    format: "mp4" as const,
    videoCodec: video.codec_name,
    audioCodec: audio.codec_name,
    audio: true,
    loop: false,
    bytes,
    frames,
    fps,
    durationMs,
    expectedMs: expected.durationMs,
    width,
    height,
    streamLengthDifferenceMs: skew,
    integratedLufs: loudness === "-inf" ? null : Number(loudness),
    truePeakDbtp: peak === "-inf" ? null : Number(peak),
    blackFrames: blackIntervals(plan, stderr),
  };
}

const previewLimit = 22 * 1024 * 1024;
function previewOutput(plan: Plan, durationMs: number, retry = false) {
  const { fps } = plan.timeline;
  const side = Math.min(960, Math.max(plan.canvas.w, plan.canvas.h));
  const budget = Math.floor(((previewLimit * 8) / durationMs) * 0.9) - 80;
  const kbps = Math.floor(Math.min(fps === 120 ? 4200 : fps === 60 ? 2600 : 1700, budget) * (retry ? 0.65 : 1));
  if (kbps < 90) return [];
  return [
    "-vf",
    `scale=${side}:${side}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,fps=${fps}`,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-threads",
    "2",
    "-b:v",
    `${kbps}k`,
    "-maxrate",
    `${kbps}k`,
    "-bufsize",
    `${kbps * 2}k`,
    "-c:a",
    "aac",
    "-b:a",
    "80k",
    "-movflags",
    "+faststart",
    join(plan.cwd, "preview.mp4"),
  ];
}

// Check encoded loudness and black intervals while generating the optional
// proxy from the same full decode. A failed proxy never skips master review.
async function checkAndPreview(plan: Plan, master: string, durationMs: number, outputs: Outputs) {
  const input = [...fileInput, "-threads", "2", "-i", master];
  const checks = [...countFrames, ...input, ...blackCheck, "-af", `${NORMALIZE}:print_format=json`, "-f", "null", "-"];
  const proxy = previewOutput(plan, durationMs);
  const path = join(plan.cwd, "preview.mp4");
  if (!proxy.length) {
    plan.warnings.add("preview_oversized");
    return encode(plan, checks, true);
  }
  let result: Awaited<ReturnType<typeof encode>>;
  try {
    result = await encode(plan, [...checks, ...proxy], true);
  } catch {
    plan.signal?.throwIfAborted();
    plan.warnings.add("preview_failed");
    return encode(plan, checks, true);
  }
  try {
    let { size } = await stat(path);
    if (size >= previewLimit) {
      const retry = previewOutput(plan, durationMs, true);
      if (retry.length) {
        await encode(plan, [...input, ...retry]);
        size = (await stat(path)).size;
      }
    }
    if (size >= previewLimit) plan.warnings.add("preview_oversized");
    else {
      const preview = await probe(plan, path);
      if (
        preview.video?.codec_name === "h264" &&
        preview.audio?.codec_name === "aac" &&
        Math.abs(preview.durationMs - durationMs) <= 80
      )
        outputs.preview = path;
      else plan.warnings.add("preview_failed");
    }
  } catch {
    plan.signal?.throwIfAborted();
    plan.warnings.add("preview_failed");
  }
  return result;
}

async function deliver(plan: PreparedPlan, request: Request, started: number) {
  const { outputDir, projectVersion } = request;
  await request.onProgress?.("render");
  const master = join(plan.cwd, "master.mp4");
  const report = join(plan.cwd, "review.json");
  const cover = join(plan.cwd, "cover.png");
  const outputs: Outputs = { master, report, cover };
  const cards = plan.segments.flatMap((s) => s.cards);
  if (cards.length) {
    outputs.subtitles = join(plan.cwd, "subtitles.srt");
    await writeFile(outputs.subtitles, srt(cards));
    if (!(await paintCaptions(plan, cards, plan.timeline.captionStyle))) {
      plan.warnings.add("captions_external");
      for (const segment of plan.segments) segment.cards = [];
    }
  }
  for (const [i, segment] of plan.segments.entries()) {
    plan.signal?.throwIfAborted();
    await compose(plan, i, segment);
  }
  await joinSegments(plan);
  const { requested, effective, estimatedBytes } = plan.output;
  const gif = effective.format === "gif";
  if (gif) {
    const path = join(plan.cwd, "master.gif");
    await encode(plan, [
      ...fileInput,
      "-i",
      master,
      "-an",
      "-vf",
      `fps=${effective.fps},scale=${effective.width}:${effective.height}:flags=lanczos,setsar=1`,
      "-loop",
      "0",
      // The muxer otherwise repeats the preceding delay, which is not
      // necessarily the remaining interval on the cumulative GIF clock.
      "-final_delay",
      String(studioGifTicks(effective.frames) - studioGifTicks(effective.frames - 1)),
      path,
    ]);
    outputs.master = path;
  }
  plan.signal?.throwIfAborted();
  await request.onProgress?.("checking");
  const stats = await (gif ? reviewGif(plan, outputs.master) : reviewMp4(plan, outputs.master, outputs)).catch(
    (error) => {
      plan.signal?.throwIfAborted();
      throw new Error("studio_invalid_master", { cause: error });
    },
  );
  await encode(plan, [...(gif ? gifInput : fileInput), "-i", outputs.master, "-frames:v", "1", cover]);
  const files = Object.fromEntries(
    Object.entries(outputs)
      .filter((entry): entry is [string, string] => !!entry[1])
      .map(([key, path]) => [key, basename(path)]),
  );
  const warnings = [...plan.warnings];
  const used = new Set(plan.cutList.map(({ take }) => take.id));
  const cameraCoverage = request.takes.flatMap((take, index) => {
    const coverage = used.has(take.id) && studioCameraCoverage(take);
    return coverage ? [{ take: index + 1, ...coverage }] : [];
  });
  await writeFile(
    report,
    JSON.stringify(
      {
        ...stats,
        projectVersion,
        deliveryVersion: request.deliveryVersion,
        requested,
        effective,
        estimatedBytes,
        actual: stats,
        verified: gif
          ? ["decode", "canvas", "frames", "delays", "loop", "no_audio"]
          : ["decode", "container", "codecs", "canvas", "frames", "duration", "fps", "loudness"],
        files,
        warnings,
        elapsedMs: Date.now() - started,
        subtitles: captionCues(cards).length,
        editingFps: plan.timeline.fps,
        ...(cameraCoverage.length && { cameraCoverage }),
        clips: plan.cutList.map(({ clip, startMs, frames, repositioned }) => ({
          id: clip.id,
          startMs,
          frames,
          repositioned,
        })),
      },
      null,
      2,
    ),
  );
  plan.signal?.throwIfAborted();
  for (const k of Object.keys(outputs) as (keyof Outputs)[]) {
    const path = outputs[k];
    if (path) {
      outputs[k] = join(outputDir, basename(path));
      await rename(path, outputs[k]);
    }
  }
  const { format, width, height, frames, fps, durationMs, audio, loop, bytes } = stats;
  return { outputs, warnings, actual: { format, width, height, frames, fps, durationMs, audio, loop, bytes } };
}

// Host owns the workspace boundary and allocates a per-version output
// directory. Only validated artifacts escape the private staging directory.
export async function renderStudio(
  request: Request,
): Promise<{ outputs: Outputs; warnings: string[]; actual: Omit<StudioDelivery, "version"> }> {
  request.signal?.throwIfAborted();
  if (!isAbsolute(request.outputDir)) throw new Error("studio_invalid_path");
  const started = Date.now();
  await mkdir(request.outputDir, { recursive: true });
  const cwd = await mkdtemp(join(request.outputDir, ".studio-"));
  try {
    return await deliver(await prepare(request, cwd), request, started);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
