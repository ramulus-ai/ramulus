import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type StudioClip,
  type StudioEffectSpan,
  type StudioOutputPlan,
  type StudioTake,
  type StudioTimeline,
  studioCameraChannels,
  type studioCameraSquare,
  studioCaptionPosition,
  studioClickFrames,
  studioCropPixels,
  studioCursorMotion,
  studioCursorSize,
  studioEffectPointer,
  studioFrameAt,
  studioFrameIndex,
  studioLoupeDiameter,
  studioRipple,
  studioShortcutFrames,
  studioZoomAt,
} from "@ramulus/core";
import { type AudioPart, audioGraph, audioOutputMaps } from "./audio.ts";
import { personMatte } from "./cutout.ts";
import { type StudioRenderCurve, studioRenderEffects } from "./frame-effects.ts";
import { type Box, cameraSurround, even, fitBox, frame, matte, paintCaptions, type Subtitle } from "./layers.ts";
import { encode, fileInput, type MediaJob } from "./media.ts";
import { type ClipPointer, cursorAtlas, cursorImage, pointerLayers, type readPointer } from "./pointer.ts";
import { handTexture } from "./pointing-hand.ts";

export interface Segment {
  clip: StudioClip;
  take: StudioTake;
  startMs: number;
  frames: number;
  cards: Subtitle[];
  authored: StudioClip;
  clipIndex: number;
  frameOffset: number;
  audio?: AudioPart;
  cameraSquare?: ReturnType<typeof studioCameraSquare>;
  repositioned?: { x: number; y: number };
  file: string;
}

export interface Plan extends MediaJob {
  canvas: Box;
  output: StudioOutputPlan;
  wallpaper?: Buffer;
  audioFiles?: ReadonlyMap<string, string> | undefined;
  timeline: StudioTimeline;
  gifRanges?: ReadonlyMap<string, StudioEffectSpan>;
  segments: Segment[];
  warnings: Set<string>;
  tracks: Map<string, Awaited<ReturnType<typeof readPointer>>>;
  pointer?: ReturnType<typeof clipPointerPlan>;
  layers: Set<string>;
}

// Sections are composed in order. Retain just the current clip's verified
// trajectory, built after the source picture windows have been resolved.
function clipPointerPlan(plan: Plan, { authored, clipIndex, take }: Segment) {
  const { timeline } = plan;
  const samples = plan.tracks.get(take.id) ?? [];
  const track = studioEffectPointer(samples, authored, timeline);
  const sample =
    !authored.cursorHidden && take.cursorEmbedded === false && track.events.length
      ? studioCursorMotion(samples, track, authored, timeline, take.width, take.height, clipIndex)
      : undefined;
  return { authored, timeline, track, sample };
}

type Clicks = ReturnType<typeof studioClickFrames>;

// FFmpeg sees only numeric expressions, fixed identifiers and local inputs.
// Keep text and all user paths outside the filter graph.
class Graph {
  args: string[] = [];
  filters: string[] = [];
  inputs = 0;
  input(path: string, startMs?: number) {
    if (startMs !== undefined) this.args.push(...fileInput, "-ss", String(startMs / 1000), "-noaccurate_seek");
    this.args.push("-threads", "2", "-i", path);
    return String(this.inputs++);
  }
  add(source: string, filter: string) {
    const tag = `s${this.filters.length}`;
    this.filters.push(`[${source}]${filter}[${tag}]`);
    return tag;
  }
  combine(a: string, b: string, filter: string) {
    return this.add(`${a}][${b}`, filter);
  }
}

async function rounded(g: Graph, plan: Plan, src: string, w: number, h: number, round: boolean) {
  const path = join(plan.cwd, `mask-${w}-${h}-${round}.pgm`);
  if (!plan.layers.has(path)) {
    await matte(path, w, h, round, plan.signal);
    plan.layers.add(path);
  }
  return g.combine(src, `${g.input(path)}:v`, "alphamerge");
}

async function ringImage(plan: Plan, size: number, lens: boolean) {
  const path = join(plan.cwd, `${lens ? "lens" : "click"}-${size}.pam`);
  if (!plan.layers.has(path)) {
    const pixels = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x - size / 2, y - size / 2) / size;
        if (lens) {
          if (d > 0.488 && d < 0.5) pixels.writeUInt32BE(0xffffffd9, 4 * (y * size + x));
        } else if (d < 0.49) pixels.writeUInt32BE(d > 0.455 ? 0xffc156ff : 0xffc15630, 4 * (y * size + x));
      }
    await writeFile(
      path,
      Buffer.concat([
        Buffer.from(`P7\nWIDTH ${size}\nHEIGHT ${size}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`),
        pixels,
      ]),
    );
    plan.layers.add(path);
  }
  return path;
}

async function pointer(g: Graph, plan: Plan, src: string, segment: Segment, clicks: Clicks) {
  const { timeline } = plan;
  const { take } = segment;
  if (!clicks.length) return src;
  const size = even(Math.max(12, Math.min(take.width, take.height) * 0.06));
  const path = await ringImage(plan, size, false);
  const ring = g.input(path);
  for (const { click, from, to, age } of clicks) {
    let effect = `${ring}:v`;
    if (timeline.clickEffect === "ripple") {
      // Scale and fade on the original click clock, then align these
      // pictures to local integer frames without rounding a negative PTS.
      const { seconds, fadeSeconds } = studioRipple;
      effect = g.add(
        effect,
        [
          `loop=loop=${to - from - 1}:size=1:start=0`,
          `settb=AVTB,setpts=(N/${timeline.fps}+${age})/TB`,
          `format=rgba,fade=t=out:alpha=1:st=${(seconds - fadeSeconds).toFixed(3)}:d=${fadeSeconds}`,
          `scale=w='2*trunc(${size}*(1.3-0.95*pow(1-clip(t/${seconds},0,1),2))/2)':h=-2:eval=frame`,
          `settb=1/${timeline.fps},setpts=N+${from}`,
        ].join(","),
      );
    }
    src = g.combine(src, effect, `overlay=x=W*${click.x}-w/2:y=H*${click.y}-h/2:enable='between(n,${from},${to - 1})'`);
  }
  return src;
}

async function redraw(
  g: Graph,
  plan: Plan,
  src: string,
  segment: Segment,
  { track, sample }: ReturnType<typeof clipPointerPlan>,
  clicks: Clicks,
  box: Box,
  delta: string | undefined,
) {
  const { take, authored, frameOffset, frames } = segment;
  if (!sample) return src;
  const size = studioCursorSize(take.width, take.height, box.w, plan.timeline.cursorScale);
  const { positions, transforms, tile, slots, rotating, blurring } = pointerLayers(
    track,
    authored,
    plan.timeline,
    sample,
    frameOffset,
    frames,
    size,
  );
  if (!positions) return src;
  const file = join(
    plan.cwd,
    `pointer-${plan.timeline.cursorStyle ?? "classic"}-${size}-${tile}-${slots.join("-")}.pam`,
  );
  if (!plan.layers.has(file)) {
    await writeFile(
      file,
      tile === size
        ? cursorImage(size, plan.timeline.cursorStyle)
        : cursorAtlas(
            size,
            tile,
            slots,
            plan.timeline.cursorStyle,
            slots.includes("hand") ? await handTexture(plan, size) : undefined,
          ),
    );
    plan.layers.add(file);
  }
  await writeFile(join(plan.cwd, "cursor.cmd"), positions, { mode: 0o600 });
  const move = g.add(src, "sendcmd=f=cursor.cmd");
  let arrow = `${g.input(file)}:v`;
  const fps = plan.timeline.fps;
  const clock = `loop=loop=${frames - 1}:size=1,settb=1/${fps},setpts=N`;
  if (transforms) {
    await writeFile(join(plan.cwd, "motion.cmd"), transforms, { mode: 0o600 });
    const filters = [clock, "sendcmd=f=motion.cmd", `crop@glyph=w=${tile}:h=${tile}:x=0:y=0:exact=1`];
    if (rotating || blurring) {
      filters.push("format=gbrap", "premultiply=inplace=1");
      if (rotating) filters.push("rotate@tilt=angle=0:c=black@0");
      if (blurring) filters.push("dblur@motion=radius=0:angle=0");
      filters.push("unpremultiply=inplace=1");
    }
    arrow = g.add(arrow, filters.join(","));
  }

  const presses =
    plan.timeline.clickEffect === "ripple" && plan.timeline.motion !== "instant"
      ? clicks.filter(({ age }) => age < studioRipple.pressSeconds)
      : [];
  if (delta || presses.length) {
    // Resize the texture about its hotspot. The screen-space position
    // remains independent of zoom and click feedback.
    const counterZoom = delta ? `/(1+${delta.replaceAll("on", `(t*${fps})`)})` : "";
    // Same bounded sine envelope as studioPressScale, in output seconds.
    const pulses = presses.map(
      ({ seconds }) => `pow(sin(PI*clip((t+${frameOffset}/${fps}-${seconds})/${studioRipple.pressSeconds},0,1)),2)`,
    );
    const press = pulses.length ? `*(1-${studioRipple.shrink}*min(1,${pulses.join("+")}))` : "";
    arrow = g.add(
      arrow,
      `${transforms ? "" : `${clock},`}scale=w='max(2,2*round(${tile / 2}${press}${counterZoom}))':h=-2:eval=frame`,
    );
  }
  return g.combine(move, arrow, "overlay@cursor=x=-4096:y=-4096:format=yuv444");
}

async function addZoom(
  g: Graph,
  plan: Plan,
  src: string,
  segment: Segment,
  box: Box,
  curve: StudioRenderCurve | undefined,
  lensScale?: number,
  suffix = 0,
) {
  const { take } = segment;
  const fitScreen = `scale=${box.w}:${box.h}:flags=lanczos,setsar=1`;
  if (!curve) return g.add(src, fitScreen);
  const { progress, x, y } = curve;
  const { fps } = plan.timeline;
  if (lensScale !== undefined) {
    const d = studioLoupeDiameter(box.w, box.h);
    const clock = (expr: string) => expr.replaceAll("on", `(t*${fps})`);
    // Clamp the lens and its sampled region together. Near an edge, place
    // the same source point under the tip rather than letting the crop drift.
    const left = `clip(${box.w}*${clock(x)}-${d / 2},0,${box.w - d})`;
    const top = `clip(${box.h}*${clock(y)}-${d / 2},0,${box.h - d})`;
    const srcX = `(${clock(x)}*${box.w}*(1-${1 / lensScale})+${left}/${lensScale})*iw/${box.w}`;
    const srcY = `(${clock(y)}*${box.h}*(1-${1 / lensScale})+${top}/${lensScale})*ih/${box.h}`;
    g.filters.push(`[${src}]split[base${suffix}][sample${suffix}]`);
    const screen = g.add(`base${suffix}`, fitScreen);
    const sample = g.add(
      `sample${suffix}`,
      `crop=w='max(2,iw*${d / box.w / lensScale})':h='max(2,ih*${d / box.h / lensScale})':x='${srcX}':y='${srcY}':exact=1,scale=${d}:${d}:flags=lanczos,setsar=1`,
    );
    const border = g.input(await ringImage(plan, d, true));
    const rimmed = g.combine(sample, `${border}:v`, "overlay");
    let lens = await rounded(g, plan, rimmed, d, d, true);
    if (plan.timeline.motion !== "instant") {
      const p = clock(progress);
      lens = g.add(lens, `scale=w='max(2,2*round(${d / 2}*(0.6+0.4*${p})))':h=-2:eval=frame`);
    }
    return g.combine(
      screen,
      lens,
      `overlay=x='${left}+(${d}-w)/2':y='${top}+(${d}-h)/2':enable='gt(${clock(progress)},0)'`,
    );
  }
  // zoompan rounds subsampled crop origins to even source pixels. Use a
  // full-chroma working plane to halve those jumps, and supersample small
  // sources within a fixed working-set bound before resampling the shot.
  const upscale = take.width * take.height <= 1300000 ? 2 : 1;
  const precision = upscale === 2 ? "scale=2*iw:2*ih:flags=lanczos,format=yuv444p," : "format=yuv444p,";
  return g.add(
    src,
    precision +
      `zoompan=z='1+${curve.delta}':x='(iw-iw/zoom)*${x}':y='(ih-ih/zoom)*${y}':d=1:s=${box.w}x${box.h}:fps=${fps},setsar=1`,
  );
}

// Preserve explicit manual placements. For an unlocked default corner, move
// once at the cut if it would obscure a focus point or a confirmed click.
function safeCamera(
  plan: Plan,
  segment: Segment,
  box: Box,
  size: number,
  margin: number,
  clicks: ClipPointer["clicks"],
) {
  const { clip } = segment;
  const target = clip.camera;
  if (!target) throw new Error("studio_camera_unavailable");
  const { w, h } = plan.canvas;
  const index = plan.segments.indexOf(segment);
  const previous = plan.segments[index - 1];
  const { authored } = segment;
  const points = clicks.flatMap(({ x, y, ms }) => {
    // Also test the location the audience actually sees after the crop.
    const at = Math.max(ms, clip.startMs);
    const active = plan.timeline.effects
      ? studioFrameAt(plan.timeline, segment.startMs + (at - clip.startMs) / clip.rate)
      : undefined;
    const focus =
      active?.zoom ??
      studioZoomAt(
        authored,
        (at - authored.startMs) / authored.rate,
        plan.timeline.motion,
        plan.timeline.clips[segment.clipIndex - 1],
        plan.timeline.clips[segment.clipIndex + 1],
      );
    const mapped = { x: focus.x + (x - focus.x) * focus.scale, y: focus.y + (y - focus.y) * focus.scale };
    return (active?.clip ?? clip).zoom?.style !== "loupe" &&
      mapped.x >= 0 &&
      mapped.x <= 1 &&
      mapped.y >= 0 &&
      mapped.y <= 1
      ? [{ x, y }, mapped]
      : [{ x, y }];
  });
  for (const z of studioRenderEffects(plan.timeline, segment).focus) {
    for (let k = 0; k <= 4; k++)
      points.push({ x: z.x + (((z.toX ?? z.x) - z.x) * k) / 4, y: z.y + (((z.toY ?? z.y) - z.y) * k) / 4 });
  }
  const clear = ({ x, y }: { x: number; y: number }) => {
    const left = margin + (w - size - 2 * margin) * x,
      top = margin + (h - size - 2 * margin) * y;
    return points.every((p) => {
      const px = box.x + p.x * box.w,
        py = box.y + p.y * box.h;
      return px < left - margin || px > left + size + margin || py < top - margin || py > top + size + margin;
    });
  };
  // Stick with a safe alternate corner through related, uninterrupted
  // actions, so the presenter doesn't pop between corners at every cut.
  const auto = !clip.locked && target.x >= 0.95 && target.y >= 0.95;
  if (
    auto &&
    previous?.repositioned &&
    previous.clip.take === clip.take &&
    previous.clip.camera?.layout === target.layout &&
    previous.clip.endMs === clip.startMs &&
    clear(previous.repositioned)
  ) {
    segment.repositioned = previous.repositioned;
    return previous.repositioned;
  }
  if (clear(target)) return target;
  if (auto) {
    const other = [
      { x: 0, y: 1 },
      { x: 1, y: 0 },
      { x: 0, y: 0 },
    ].find(clear);
    if (other) {
      segment.repositioned = other;
      return other;
    }
  }
  plan.warnings.add("camera_overlap");
  return target;
}

async function cameraGraph(
  g: Graph,
  plan: Plan,
  segment: Segment,
  src: string,
  area: Box,
  box: Box,
  progress: string,
  track: ClipPointer,
  clicks: Clicks,
) {
  const { clip, take } = segment,
    { canvas, timeline } = plan;
  const camera = clip.camera;
  if (!camera || camera.layout === "hidden") return src;
  if (!take.camera) {
    plan.warnings.add("camera_unavailable");
    return src;
  }
  const fill = camera.layout === "split" || camera.layout === "fullscreen";

  const size = even(Math.max(12, Math.min(canvas.w * camera.size, 0.92 * Math.min(canvas.w, canvas.h))));
  const w = fill ? area.w : size,
    h = fill ? area.h : size;
  const cameraAt = clip.startMs - (take.cameraOffsetMs ?? 0);
  if (cameraAt + clip.endMs - clip.startMs <= 0) return src;
  // A camera opened after the screen has no earlier frames. Delay the overlay
  // without freezing its first image into the gap.
  // fps sets a 1/fps time base. A fractional PTS offset would truncate
  // to the preceding frame, showing the camera before it was available.
  const delayFrames = studioFrameIndex(Math.max(0, -cameraAt) / clip.rate, timeline.fps, "ceil");
  if (delayFrames >= segment.frames) return src;
  const startMs = Math.max(0, cameraAt);
  const cameraSource = g.input(take.camera, startMs);
  const color = studioCameraChannels(camera);
  const region = camera.crop;
  // Both decodes use the same in-point, clock and source square. Only the
  // final scale differs. Mirror once after attaching the alpha plane.
  const square = segment.cameraSquare;
  let sourceFilter = `settb=AVTB,setpts=PTS/${clip.rate},fps=${timeline.fps}:start_time=0`;
  if (square) sourceFilter += `,crop=${square.size}:${square.size}:${square.x}:${square.y}:exact=1`;
  else if (region)
    sourceFilter += `,crop=w=max(2\\,floor(iw*${region.width})):h=max(2\\,floor(ih*${region.height})):x=iw*${region.x}:y=ih*${region.y}:exact=1`;
  const chain = [
    sourceFilter,
    `setpts=PTS+${delayFrames}`,
    ...(camera.brightness || camera.warmth
      ? [`colorchannelmixer=rr=${color.red}:gg=${color.green}:bb=${color.blue}`]
      : []),
    square ? `scale=${w}:${h}` : `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`,
    "setsar=1",
  ];
  let layer = g.add(`${cameraSource}:v:0`, chain.join(","));
  let mask: string | undefined;
  if (camera.layout === "cutout") {
    if (square)
      mask = await personMatte(plan, take.camera, startMs, sourceFilter, timeline.fps, segment.frames - delayFrames);
    if (!mask) plan.warnings.add("camera_cutout_fallback");
  }
  if (mask) {
    const alpha = g.add(
      `${g.input(mask)}:v`,
      `settb=1/${timeline.fps},setpts=N+${delayFrames},scale=${w}:${h},format=gray`,
    );
    layer = g.combine(layer, alpha, "alphamerge=shortest=1");
  }
  if (camera.mirror) layer = g.add(layer, "hflip");
  let x = String(area.x),
    y = String(area.y);
  if (!fill) {
    const gap = mask ? 0 : even(size * 0.12);
    const outer = size + gap * 2;
    if (!mask) {
      layer = await rounded(g, plan, layer, w, h, camera.round ?? false);
      const surround = join(plan.cwd, `camera-${size}-${camera.round ?? false}.pam`);
      if (!plan.layers.has(surround)) {
        await cameraSurround(surround, size, gap, camera.round ?? false, timeline.shadow ?? 0.48, plan.signal);
        plan.layers.add(surround);
      }
      layer = g.add(layer, `format=rgba,pad=${outer}:${outer}:${gap}:${gap}:color=black@0`);
      layer = g.combine(layer, `${g.input(surround)}:v`, "overlay=format=auto");
    }
    if (progress !== "0") {
      const curve = progress.replaceAll("on", `(t*${timeline.fps})`);
      const shrink = 1 - (camera.zoomFactor ?? 0.67);
      layer = g.add(layer, `scale=w='max(2,2*round(${outer / 2}*(1-${shrink}*${curve})))':h=-2:eval=frame`);
    }
    const margin = even(0.025 * Math.min(canvas.w, canvas.h));
    // Keep camera placement local to the visible actions, including a
    // ring still active from a preceding section.
    const visible = new Set(clicks.map(({ click }) => click));
    const points = track.clicks.filter((c) => visible.has(c) || (c.ms >= clip.startMs && c.ms < clip.endMs));
    const anchor = safeCamera(plan, segment, box, size, margin, points);
    x = `${margin}+(W-w-${margin * 2})*${anchor.x}+w*(${((anchor.x * 2 - 1) * gap) / outer})`;
    y = `${margin}+(H-h-${margin * 2})*${anchor.y}+h*(${((anchor.y * 2 - 1) * gap) / outer})`;
  }
  return g.combine(src, layer, `overlay=x='${x}':y='${y}':repeatlast=0:eof_action=pass`);
}

// Reuse the local caption painter. At most three fixed badges are needed,
// regardless of the number of shortcuts. Keep them out of the SRT track.
async function shortcutGraph(g: Graph, plan: Plan, segment: Segment, src: string) {
  // A camera switch partitions the render, not the user's edit. Check the
  // entire press against the original cut and the final picture protections
  // before projecting the allowed frames into this camera section.
  const { take, frames, authored, frameOffset: offset } = segment;
  const hints = studioShortcutFrames(take, authored, plan.timeline.fps, plan.timeline).flatMap((hint) => {
    const from = Math.max(0, hint.from - offset);
    const to = Math.min(frames, hint.to - offset);
    return from < to ? [{ from, to, label: hint.label }] : [];
  });
  if (!hints.length) return src;
  const labels = [...new Set(hints.map((h) => h.label))];
  const cards = labels.map((label, i) => ({
    file: join(plan.cwd, `shortcut-${i}.png`),
    lines: [label],
    startMs: 0,
    endMs: 0,
  }));
  if (!(await paintCaptions(plan, cards))) throw new Error("studio_shortcut_render");
  const width = even(Math.min(plan.canvas.w * 0.84, plan.canvas.h * 0.9));
  for (const card of cards) {
    const active = hints
      .filter((h) => h.label === card.lines[0])
      .map((h) => `between(n,${h.from},${h.to - 1})`)
      .join("+");
    const badge = g.add(
      `${g.input(card.file)}:v`,
      `scale=1000:154:flags=lanczos,crop=260:88:370:66,scale=${even(width * 0.26)}:-2:flags=lanczos`,
    );
    src = g.combine(src, badge, `overlay=x=W*0.13-w/2:y=H*0.32-h/2:enable='${active}'`);
  }
  return src;
}

export async function compose(plan: Plan, index: number, segment: Segment) {
  const { clip, take, frames } = segment;
  const { canvas, timeline } = plan;
  const { w, h } = canvas;
  const { fps } = timeline;
  const { classic, lenses, progress, sourceCovers, covers, highlights } = studioRenderEffects(
    timeline,
    segment,
    plan.gifRanges,
  );
  const screenArea = { ...canvas },
    faceArea = { ...canvas };
  if (clip.camera?.layout === "split" && take.camera) {
    if (w >= h) {
      screenArea.w = even(w * 0.66);
      faceArea.x = screenArea.w;
      faceArea.w = w - faceArea.x;
    } else {
      screenArea.h = even(h * 0.66);
      faceArea.y = screenArea.h;
      faceArea.h = h - faceArea.y;
    }
  }
  const crop = studioCropPixels(take.width, take.height, clip.crop);
  const box = fitBox(crop.w, crop.h, screenArea, timeline.padding ?? 0.05);
  const g = new Graph();
  g.input(take.screen, clip.startMs);
  // Keep keyframe preroll so an idle VFR desktop has a valid image at
  // the requested in-point. Resample by PTS before applying frame curves.
  let src = g.add(
    "0:v:0",
    [
      ...sourceCovers,
      "settb=AVTB",
      `setpts=PTS/${clip.rate}`,
      `fps=${fps}:start_time=0`,
      `tpad=stop_mode=clone:stop=${frames}`,
      `trim=end_frame=${frames}`,
      "setpts=PTS-STARTPTS",
      ...highlights,
      ...covers,
    ].join(","),
  );
  if (!index || !plan.pointer || plan.pointer.authored !== segment.authored || plan.pointer.timeline !== timeline)
    plan.pointer = clipPointerPlan(plan, segment);
  const { track } = plan.pointer;
  const clicks = studioClickFrames(track, segment.authored, timeline, segment.frameOffset, frames);
  if (clicks.length && track.clicks.length > studioRipple.limit) plan.warnings.add("clicks_limited");
  const screen = src;
  src = await pointer(g, plan, src, segment, clicks);
  src = await redraw(g, plan, src, segment, plan.pointer, clicks, box, classic?.delta);
  // Reapply covers over cursor tails before the lens samples the source.
  if (covers.length && src !== screen) src = g.add(src, covers.join(","));
  if (clip.crop) src = g.add(src, `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}:exact=1`);
  if (!lenses.length || classic) src = await addZoom(g, plan, src, segment, box, classic);
  for (const [j, lens] of lenses.entries()) src = await addZoom(g, plan, src, segment, box, lens.curve, lens.scale, j);
  if (box.w !== w || box.h !== h || timeline.radius !== 0) {
    src = g.add(src, `pad=${w}:${h}:${box.x}:${box.y}`);
    const path = join(plan.cwd, `frame-${box.x}-${box.y}-${box.w}-${box.h}.pam`);
    if (!plan.layers.has(path)) {
      await frame(path, canvas, box, timeline, plan.wallpaper, plan.signal);
      plan.layers.add(path);
    }
    src = g.combine(src, `${g.input(path)}:v`, "overlay");
  }
  src = await cameraGraph(g, plan, segment, src, faceArea, box, progress, track, clicks);
  const width = even(Math.min(w * 0.84, h * 0.9));
  const firstCaption = segment.cards[0];
  if (firstCaption) {
    const position = studioCaptionPosition(
      clip,
      !!take.camera,
      w / h,
      segment.cards.flatMap((c) => c.lines),
      timeline.captionStyle,
      segment.repositioned,
      timeline.effects,
    );
    const y = position === "top" ? "H*0.08" : position === "center" ? "(H-h)/2" : "H*0.92-h";
    let file = firstCaption.file;
    if (segment.cards.length > 1) {
      // One input per segment even with hundreds of word changes. FFmpeg
      // needs the per-image framerate option for frame-exact concatenation.
      // The list contains only generated local basenames and numeric values.
      const list = ["ffconcat version 1.0"];
      let frame = 0;
      for (const card of segment.cards) {
        const name = basename(card.file);
        if (!/^caption-\d+\.png$/.test(name) || !card.frames) throw new Error("studio_invalid_timeline");
        const end = frame + card.frames;
        const micros = Math.round((end * 1e6) / fps) - Math.round((frame * 1e6) / fps);
        list.push(`file ${name}`, `option framerate ${fps}`, `duration ${micros}us`);
        frame = end;
      }
      file = join(plan.cwd, "captions.ffconcat");
      await writeFile(file, `${list.join("\n")}\n`, { mode: 0o600 });
      g.args.push("-protocol_whitelist", "file", "-f", "concat", "-safe", "0");
    }
    const caption = g.add(`${g.input(file)}:v`, `scale=${width}:-2:flags=lanczos`);
    src = g.combine(src, caption, `overlay=x=(W-w)/2:y=${y}`);
  }
  src = await shortcutGraph(g, plan, segment, src);
  // The first camera section starts at the authored in-point. Share its
  // screen input, but mix sound once for the full clip, including only
  // clicks that survive the same source protection as the picture.
  const { audio } = segment;
  if (audio) audio.status = audioGraph(g, audio, take, timeline, track.clicks, plan.audioFiles);
  const stripMetadata = ["-map_metadata", "-1", "-map_chapters", "-1"];
  await encode(plan, [
    ...g.args,
    "-filter_complex",
    g.filters.join(";"),
    "-map",
    `[${src}]`,
    "-pix_fmt",
    "yuv420p",
    "-c:v",
    "libx264",
    "-threads",
    "3",
    "-preset",
    "veryfast",
    // One- and two-frame parts lack the reorder delay of longer B-frame
    // runs. Keep decode timestamps continuous across a stream-copy join.
    ...(plan.segments.some((s) => s.frames < 3) ? ["-bf", "0"] : []),
    "-crf",
    String(plan.output.videoCrf),
    ...stripMetadata,
    segment.file,
    ...(audio ? [...audioOutputMaps(timeline), "-c:a", "pcm_f32le", ...stripMetadata, audio.file] : []),
  ]);
}
