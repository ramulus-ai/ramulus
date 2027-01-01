import {
  type StudioAudioBus,
  type StudioClip,
  type StudioEffectSpan,
  type StudioFrameRate,
  type StudioSpeech,
  type StudioTake,
  studioCameraRange,
} from "@ramulus/core";
import {
  type CSSProperties,
  memo,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { type AudioRow, type AudioSelection, AudioTrack, audioIcons } from "./AudioTrack.tsx";
import { Tool } from "./EditorTools.tsx";
import { EffectTrack } from "./EffectTrack.tsx";
import { dragEffect, type Edge, type EffectRange, retimeEffect } from "./effects.ts";
import { dragTrim, dragZoom, duration, locate, type Playhead, position, type segments, timecode } from "./timeline.ts";
import type { EffectEditor } from "./use-effect-editor.ts";

type Span = ReturnType<typeof segments>["spans"][number];
type Lane = "clip" | "zoom" | "mask" | "camera" | "caption";
type EffectDrag = {
  lane: "mask" | "zoom";
  span: StudioEffectSpan | undefined;
  edge: Edge;
  start: number;
  model: EffectEditor["index"];
  x: number;
  width: number;
  range?: EffectRange;
  moved?: boolean;
};
type Drag = {
  lane: "clip" | "zoom";
  part: "left" | "right" | "move";
  x: number;
  width: number;
  span: Span;
  index: number;
  clip: StudioClip;
  anchor: number;
  source: number;
  limit: number;
};

export type TrimPreview = { original: StudioClip; clip: StudioClip; time: number };

const Wave = memo(function Wave({ clip, take }: { clip: StudioClip; take: StudioTake }) {
  const wave = take.waveform;
  if (!wave?.length || clip.muted) return null;
  const sample = (ms: number) => Math.min(wave.length - 1, Math.floor((ms / take.durationMs) * wave.length));
  const start = sample(clip.startMs),
    end = sample(clip.endMs);
  // Keep short transients visible even when a long take is fitted to the ruler.
  const resolution = Math.min(512, end - start + 1);
  const bin = (k: number) => start + Math.floor((k / resolution) * (end - start + 1));
  let path = "M0 100";
  let prev = 100;
  for (let k = 0; k < resolution; k++) {
    let peak = 0;
    for (let i = bin(k); i < bin(k + 1); i++) peak = Math.max(peak, Math.abs(wave[i] ?? 0));
    const y = 97 - Math.round(95 * Math.sqrt(Math.min(1, peak)));
    if (!k) path += `V${y}`;
    else path += `Q${k - 0.5} ${prev} ${k} ${(y + prev) / 2}`;
    prev = y;
  }
  path += `L${resolution - 0.5} ${prev}H${resolution}V100Z`;
  return (
    <svg className="vse-waveform" viewBox={`0 0 ${resolution} 100`} preserveAspectRatio="none" aria-hidden="true">
      <path d={path} fill="currentColor" />
    </svg>
  );
});

const percent = (ratio: number) => `${100 * ratio}%`;
const laneIcon = { mask: "shield", clip: "film", zoom: "zoom", caption: "type", camera: "camera" } as const;

interface Props {
  effects?: EffectEditor | undefined;
  audio: AudioRow[];
  focusedBus: StudioAudioBus | undefined;
  revealSound: (selection: AudioSelection) => void;
  gesture: (phase: "start" | "finish" | "cancel") => void;
  spans: Span[];
  total: number;
  takes: StudioTake[];
  speech: readonly StudioSpeech[];
  captionSource: StudioClip | undefined;
  active: number;
  panel: string;
  clock: Playhead;
  readTime: () => number;
  fps: StudioFrameRate;
  playing: boolean;
  jump: (i: number, ms?: number, lane?: Lane) => void;
  trim: (i: number, next: StudioClip, source: number) => void;
  preview: (next?: TrimPreview) => void;
  addZoom: (i: number, sourceTime?: number) => void;
  blocked: boolean;
}
// A scrub across a cut changes only the old and new selection. Keep the
// other visible clips, waveform paths and accessible labels mounted.
const ClipBlock = memo(function ClipBlock({
  clip,
  take,
  lane,
  clock,
  lastIndex,
  highlighted,
  index,
  start,
  total,
  pixels,
  seconds,
  v2,
  blocked,
  actions,
  laneLabel,
}: {
  clip: StudioClip;
  take: StudioTake;
  lane: Lane;
  clock: Playhead;
  lastIndex: number;
  highlighted: boolean;
  index: number;
  start: number;
  total: number;
  pixels: number;
  seconds: Intl.NumberFormat;
  v2: boolean;
  blocked: boolean;
  actions: { current: Pick<Props, "jump" | "addZoom"> };
  laneLabel: string;
}) {
  const t = useT(),
    locale = useLocale();
  const selected = useSyncExternalStore(
    clock.subscribeSelection,
    () => highlighted && index === Math.min(clock.index(), lastIndex),
  );
  const zoom = lane === "zoom" ? clip.zoom : undefined;
  const len = duration(clip);
  const range = lane === "camera" && studioCameraRange(clip, take);
  if (lane === "camera" && !range) return null;
  const from = range ? (range.startMs - clip.startMs) / clip.rate : (zoom?.startMs ?? 0),
    end = range ? (range.endMs - clip.startMs) / clip.rate : (zoom?.endMs ?? len);
  const width = end - from;
  const empty = (lane === "zoom" && !zoom) || (lane === "caption" && !clip.caption);
  const handles =
    !empty && selected && !clip.locked && (lane === "clip" || lane === "zoom") && (width / total) * pixels > 52;
  const lenLabel = seconds.format(width / 1000);
  const name =
    lane === "clip"
      ? [
          lenLabel,
          `${clip.rate.toLocaleString(locale)}×`,
          clip.cursorHidden ? t("studio.pointer.hidden") : clip.cursorRaw ? t("studio.pointer.raw") : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : lane === "camera"
        ? take.camera
          ? t(`studio.${clip.camera?.layout ?? "overlay"}`)
          : ""
        : lane === "caption"
          ? clip.caption
          : zoom
            ? `${zoom.scale.toLocaleString(locale, { maximumFractionDigits: 2 })}×`
            : t("studio.edit.addZoom");
  const label = [
    lane === "clip" ? t("studio.edit.segment", { n: index + 1 }) : laneLabel,
    timecode(start + from, locale),
    ...(v2 || range ? [timecode(start + end, locale)] : []),
    ...(v2 ? [t(clip.locked ? "studio.effect.locked" : "studio.effect.unlocked")] : []),
    name,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <button
      type="button"
      className="vse-track"
      data-index={index}
      data-lane={lane}
      aria-label={label}
      title={label}
      aria-pressed={selected}
      data-empty={empty}
      data-handles={handles}
      style={{ "--from": percent((start + from) / total), "--length": percent(width / total) } as CSSProperties}
      onClick={(e) => {
        if (!blocked && e.detail === 0)
          actions.current.jump(index, clip.startMs + (from + width * 0.5) * clip.rate, lane);
        if (e.detail === 0 && empty && lane === "zoom" && !clip.locked && !blocked) actions.current.addZoom(index);
      }}
    >
      {lane === "clip" && (width / total) * pixels >= 14 ? <Wave clip={clip} take={take} /> : null}
      {(width / total) * pixels >= 18 ? (
        <span className="vse-tag" data-part={zoom && !clip.locked ? "move" : undefined}>
          {clip.locked ? (
            <Icon name="lock" cls="xs" />
          ) : empty && lane === "zoom" ? (
            <Icon name="plus" cls="xs" />
          ) : null}
          {zoom && !clip.locked && (width / total) * pixels > 112 ? <Icon name="zoom" cls="xs" /> : null}
          <span className="ell">{name}</span>
        </span>
      ) : null}
      {handles ? (
        <>
          <i data-part="left" />
          <i data-part="right" />
        </>
      ) : null}
    </button>
  );
});

export function EditorTimebar({
  effects,
  audio,
  focusedBus,
  revealSound,
  gesture,
  spans,
  total,
  takes,
  speech,
  captionSource,
  active,
  panel,
  clock,
  readTime,
  playing,
  jump,
  trim,
  preview,
  addZoom,
  fps,
  blocked,
}: Props) {
  const t = useT(),
    locale = useLocale();
  const at = useSyncExternalStore(clock.subscribe, readTime);
  const [scale, setScale] = useState(1);
  const [left, setLeft] = useState(0);
  const effectDrag = useRef<EffectDrag | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLFieldSetElement>(null);
  const drag = useRef<Drag | null>(null);
  const [guide, setGuide] = useState<{
    ms: number;
    value: number;
    left: number;
    width: number;
    lane: Drag["lane"] | "mask";
    id?: string;
  } | null>(null);
  const pendingZoom = useRef<{ index: number; x: number; source: number } | null>(null);
  const pointer = useRef<number | null>(null);
  const [scrub, setScrub] = useState(false);
  const scrubIdle = useRef<number | undefined>(undefined);
  const stopReadingAhead = () => {
    window.clearTimeout(scrubIdle.current);
    scrubIdle.current = undefined;
    clock.setScrubbing(false);
  };
  const byId = useMemo(() => new Map(takes.map((take) => [take.id, take])), [takes]);
  const v2 = !!effects;
  const pendingSound = useRef<{ selection: AudioSelection; time: number; x: number } | null>(null);
  const lanes = useMemo(() => {
    if (focusedBus) return ["clip"] as Lane[];
    const lanes: Lane[] = ["clip", "zoom"];
    if (v2) lanes.push("mask");
    if (takes.some((t) => t.camera)) lanes.push("camera");
    if (spans.some((s) => s.clip.caption)) lanes.push("caption");
    return lanes;
  }, [takes, spans, v2, focusedBus]);
  const [client, setClient] = useState(780);
  useEffect(() => {
    const el = scroll.current;
    if (!el || !globalThis.ResizeObserver) return;
    const ro = new ResizeObserver(() => setClient(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const visible = useMemo(() => {
    if (!v2 || scale === 1) return { startMs: 0, endMs: total };
    const ms = total / (scale * Math.max(1, client));
    return { startMs: (left - client / 2) * ms, endMs: (left + 1.5 * client) * ms };
  }, [v2, left, client, total, scale]);
  const slots = Math.max(2, Math.floor((scale * client) / 92));
  // Keep whole seconds at fit for short recordings. Zoom in to reveal subsecond ticks.
  const raw = scale === 1 && total >= 2000 ? Math.max(1000, total / slots) : total / slots;
  const unit = 10 ** Math.floor(Math.log10(Math.max(1, raw)));
  const step = ([1, 2, 5, 10].find((k) => k * unit >= raw) ?? 10) * unit;
  const center = useRef(false);
  const rescale = (value: number) => {
    center.current = true;
    setScale(value);
  };
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || scrub || scale === 1) return;
    const x = (at / total) * (surface.current?.offsetWidth ?? el.scrollWidth);
    if (center.current || x < el.scrollLeft || x > el.scrollLeft + el.clientWidth - 3)
      el.scrollLeft = Math.max(0, x - (playing ? 0.14 : 0.5) * el.clientWidth);
    center.current = false;
  }, [at, playing, total, scale, scrub]);
  const seek = (time: number) => {
    const found = locate(spans, time);
    if (found) jump(found.index, found.ms);
  };
  const chooseSound = (selection: AudioSelection, ms: number) => {
    seek(ms);
    revealSound(selection);
  };
  const start = (event: PointerEvent<HTMLFieldSetElement>) => {
    if (blocked || event.button !== 0 || !event.isPrimary || pointer.current !== null) return;
    const target = event.target as HTMLElement;
    if (target.closest("[data-marker]")) return;
    const button = target.closest<HTMLButtonElement>("[data-index]");
    const part = target.closest<HTMLElement>("[data-part]")?.dataset.part;
    const lane = button?.dataset.lane as Lane | undefined;
    const index = Number(button?.dataset.index);
    const span = spans[index];
    const rect = event.currentTarget.getBoundingClientRect();
    const ms = position(event.clientX, 0, rect).x * total;
    if (effects) gesture("start");
    pointer.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    // Pointer scrubbing owns the whole ruler. Keep native range input for keyboard and assistive technology.
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    setScrub(true);
    const track = target.closest<HTMLElement>("[data-effect-lane]")?.dataset.effectLane;
    if (effects && (track === "mask" || track === "zoom")) {
      const id = target.closest<HTMLElement>("[data-effect]")?.dataset.effect;
      const block = id ? effects.index.byId.get(id) : undefined;
      effectDrag.current = {
        lane: track,
        span: block,
        edge: part === "left" || part === "right" ? part : "move",
        start: !block && track === "mask" ? Math.min(total, Math.round(ms)) : ms,
        model: effects.index,
        x: event.clientX,
        width: rect.width,
      };
      if (block) effects.choose(block, Math.min(Math.max(ms, block.startMs), block.endMs - 0.001));
      else seek(ms);
      return;
    }
    const block = target.closest<HTMLButtonElement>("[data-audio]");
    if (block) {
      const selection = {
        bus: block.dataset.bus as StudioAudioBus,
        target: block.dataset.audio as AudioSelection["target"],
      };
      const time = Math.max(Number(block.dataset.start), Math.min(ms, Number(block.dataset.end) - 0.001));
      pendingSound.current = { selection, time, x: event.clientX };
      return seek(time);
    }
    if (!span || !lane) return seek(ms);
    const { clip } = span;
    const local = Math.max(0, Math.min(duration(clip), ms - span.start));
    const source = clip.startMs + local * clip.rate;
    if (!clip.zoom && lane === "zoom" && !clip.locked) pendingZoom.current = { index, x: event.clientX, source };
    const take = byId.get(clip.take);
    if (take && part && (lane === "clip" || lane === "zoom") && !clip.locked) {
      const z = lane === "zoom" ? clip.zoom : undefined;
      const anchor = part === "left" ? (z?.startMs ?? 0) : part === "right" ? (z?.endMs ?? duration(clip)) : local;
      const edge = clip.startMs + anchor * clip.rate;
      drag.current = {
        index,
        span,
        lane,
        x: event.clientX,
        width: rect.width,
        part: part as Drag["part"],
        clip,
        limit: take.durationMs,
        anchor,
        source: edge,
      };
      jump(index, edge, lane);
    } else jump(index, source, lane);
  };
  const move = (event: PointerEvent<HTMLFieldSetElement>) => {
    if (event.pointerId !== pointer.current || blocked) return;
    const effect = effectDrag.current;
    if (effects && effect) {
      if (effect.model !== effects.index) return release();
      if (!effect.moved && Math.abs(effect.x - event.clientX) <= 3) return;
      effect.moved = true;
      const { span, edge, x, width, start, lane } = effect;
      const msPerPixel = total / Math.max(1, width);
      const delta = Math.round((event.clientX - x) * msPerPixel);
      const now = Math.max(0, Math.min(total, start + delta));
      if (!span && lane === "zoom") return seek(now);
      if (span && (span.effect.locked || effects.index.locked(span.effect))) return;
      const range = span
        ? dragEffect(effects.index, span, edge, delta, Math.min(60, msPerPixel * 5))
        : { startMs: Math.min(start, now), endMs: Math.max(start, now) };
      effect.range = range;
      if (span) effects.preview(retimeEffect(effects.index.model, span.effect, range));
      const ms = !span
        ? now
        : edge === "move"
          ? start + range.startMs - span.startMs
          : edge === "left"
            ? range.startMs
            : range.endMs;
      setGuide({
        lane,
        ms,
        value: range.endMs - range.startMs,
        left: range.startMs,
        width: range.endMs - range.startMs,
        ...(span ? { id: span.effect.id } : {}),
      });
      seek(span && edge === "right" ? Math.max(range.startMs, ms - 0.001) : ms);
      return;
    }
    if (pendingSound.current && Math.abs(pendingSound.current.x - event.clientX) > 4) pendingSound.current = null;
    if (pendingZoom.current && Math.abs(pendingZoom.current.x - event.clientX) > 4) pendingZoom.current = null;
    const info = drag.current;
    if (!info) {
      // A held pointer can stop moving without releasing capture. Request
      // read-ahead only while actively scrubbing, never on isolated jumps.
      window.clearTimeout(scrubIdle.current);
      clock.setScrubbing(true);
      scrubIdle.current = window.setTimeout(stopReadingAhead, 200);
      return seek(position(event.clientX, 0, event.currentTarget.getBoundingClientRect()).x * total);
    }
    const { x, width, part, lane, span, limit } = info;
    const delta = Math.round(((event.clientX - x) / Math.max(1, width)) * total);
    const original = span.clip;
    const clip =
      lane === "zoom"
        ? dragZoom(original, part, delta)
        : dragTrim(original, limit, part === "left" ? "left" : "right", delta, fps, speech, captionSource);
    const left = lane === "zoom" ? (clip.zoom?.startMs ?? 0) : (clip.startMs - original.startMs) / original.rate;
    const right =
      lane === "zoom" ? (clip.zoom?.endMs ?? duration(clip)) : (clip.endMs - original.startMs) / original.rate;
    const at = part === "move" ? info.anchor + left - (original.zoom?.startMs ?? 0) : part === "left" ? left : right;
    info.clip = clip;
    info.source = original.startMs + at * original.rate;
    preview({ original, clip, time: info.source });
    setGuide({
      ms: Math.max(0, Math.min(total, span.start + at)),
      value: right - left,
      left: span.start + left,
      width: right - left,
      lane,
    });
  };
  const release = (apply = false) => {
    if (pointer.current === null) return;
    const effect = effectDrag.current;
    effectDrag.current = null;
    const audioClick = pendingSound.current;
    pendingSound.current = null;
    const pending = pendingZoom.current;
    const current = drag.current;
    pointer.current = null;
    pendingZoom.current = null;
    drag.current = null;
    stopReadingAhead();
    setScrub(false);
    setGuide(null);
    preview();
    if (effect) effects?.preview(undefined);
    if (!apply || blocked || (effect && effect.model !== effects?.index)) {
      gesture("cancel");
      return;
    }
    if (effect && effects) {
      const { range, span, start, moved } = effect;
      if (!span) {
        if (effect.lane === "mask") {
          if (!range) seek(start);
          effects.setMaskRange(range && range.endMs > range.startMs ? range : undefined);
        } else if (!moved) effects.addZoom(start);
      } else if (range && (range.startMs !== span.startMs || range.endMs !== span.endMs)) {
        effects.update(retimeEffect(effects.index.model, span.effect, range));
      }
    } else {
      if (audioClick) chooseSound(audioClick.selection, audioClick.time);
      if (pending) addZoom(pending.index, pending.source);
      if (current && current.span.clip !== current.clip && current.span.clip === spans[current.index]?.clip)
        trim(current.index, current.clip, current.source);
    }
    gesture("finish");
  };

  const cancel = useRef(() => release());
  cancel.current = () => release();
  useEffect(() => {
    const abort = () => cancel.current();
    window.addEventListener("blur", abort);
    window.addEventListener("resize", abort);
    if (blocked) abort();
    return () => {
      window.removeEventListener("blur", abort);
      window.removeEventListener("resize", abort);
    };
  }, [blocked]);
  const labels = useMemo(
    () => ({
      clip: t("studio.edit.clips"),
      zoom: t("studio.zoom"),
      mask: t("studio.masks"),
      caption: t("studio.subtitles"),
      camera: t("studio.camera"),
    }),
    [t],
  );
  const actions = useRef({ jump, addZoom, effects, chooseSound });
  actions.current = { jump, addZoom, effects, chooseSound };
  // A drag changes the temporary frame plan on every move. Keep the hundreds
  // of timeline buttons and their accessible names stable until a real edit.
  const index = effects?.index,
    selected = effects?.active,
    range = effects?.range;
  const track = useMemo(
    () =>
      index && {
        index,
        active: selected,
        range,
        choose: (span: StudioEffectSpan) => actions.current.effects?.choose(span),
        label: (span: StudioEffectSpan) => actions.current.effects?.label(span) ?? "",
      },
    [index, selected, range],
  );
  useEffect(
    () => () => {
      cancel.current();
      preview();
    },
    [preview],
  );
  const seconds = useMemo(
    () =>
      new Intl.NumberFormat(locale, { style: "unit", unit: "second", unitDisplay: "narrow", maximumFractionDigits: 2 }),
    [locale],
  );
  // Keep the media clock independent from expensive waveform/label rendering.
  const marks = useMemo(() => {
    const ticks = Array.from({ length: Math.ceil(total / step) }, (_, i) => i * step).filter(
      (ms) => ms === 0 || (1 - ms / total) * scale * client > 44,
    );
    return (
      <>
        {ticks.map((x) => (
          <span key={x} style={{ left: percent(x / total) }}>
            {timecode(x, locale, step < 1000)}
          </span>
        ))}
        {spans.flatMap(({ clip, start }, index) =>
          (byId.get(clip.take)?.markers ?? [])
            .filter((ms) => ms >= clip.startMs && ms < clip.endMs)
            .map((ms) => (
              <button
                type="button"
                className="vse-marker"
                data-marker=""
                title={timecode(ms, locale)}
                aria-label={`${t("studio.mark")} ${timecode(ms, locale)}`}
                key={clip.id + ms}
                onClick={() => actions.current.jump(index, ms)}
                style={{ left: percent((start + (ms - clip.startMs) / clip.rate) / total) }}
              >
                <Icon name="mark" cls="sm" />
              </button>
            )),
        )}
      </>
    );
  }, [total, step, t, locale, spans, byId, scale, client]);
  // At fit width all clips stay mounted. Let just the two affected buttons
  // change state at a cut, without rebuilding every lane on each seek.
  const pinned = scale === 1 ? undefined : active;
  const strips = useMemo(
    () => (
      <>
        {lanes.map((lane) =>
          track && (lane === "zoom" || lane === "mask") ? (
            <EffectTrack
              key={lane}
              lane={lane}
              editor={track}
              total={total}
              pixels={scale * client}
              blocked={blocked}
              visible={visible}
            />
          ) : (
            <div key={lane} className={`vse-lane vse-lane-${lane}`}>
              {spans.map(({ clip, start }, index) => {
                if (index !== pinned && (start >= visible.endMs || start + duration(clip) <= visible.startMs))
                  return null;
                const take = byId.get(clip.take);
                if (!take) return null;
                const highlighted = ["zoom", "mask", "camera", "caption"].includes(panel) ? panel : "clip";
                return (
                  <ClipBlock
                    key={clip.id}
                    clip={clip}
                    take={take}
                    lane={lane}
                    clock={clock}
                    lastIndex={spans.length - 1}
                    highlighted={!focusedBus && highlighted === lane}
                    index={index}
                    start={start}
                    total={total}
                    pixels={scale * client}
                    seconds={seconds}
                    v2={v2}
                    blocked={blocked}
                    actions={actions}
                    laneLabel={labels[lane]}
                  />
                );
              })}
            </div>
          ),
        )}
        {audio.map((row) => (
          <AudioTrack
            key={row.bus}
            row={row}
            total={total}
            blocked={blocked}
            clock={clock}
            readTime={readTime}
            visible={visible}
            focused={row.bus === focusedBus}
            choose={(selection, ms) => actions.current.chooseSound(selection, ms)}
          />
        ))}
      </>
    ),
    [
      audio,
      focusedBus,
      readTime,
      pinned,
      clock,
      panel,
      blocked,
      client,
      labels,
      lanes,
      scale,
      spans,
      byId,
      total,
      seconds,
      track,
      visible,
      v2,
    ],
  );
  return (
    <div className="vse-timeline" data-lane={focusedBus ? "audio" : (lanes.find((l) => l === panel) ?? "clip")}>
      <div className="vse-labels">
        <div className="vse-time-scale">
          <Tool
            label={t("studio.edit.reduce")}
            icon="minus"
            disabled={scale === 1}
            onClick={() => rescale(Math.max(1, scale / 2))}
          />
          <Tool
            label={t("studio.edit.enlarge")}
            icon="plus"
            disabled={scale === 16}
            onClick={() => rescale(Math.min(16, scale * 2))}
          />
        </div>
        {lanes.map((l) => (
          <div
            key={l}
            className={`vse-label vse-lane-${l}`}
            title={labels[l]}
            style={l === "mask" ? ({ "--rows": effects?.index.maskRows.length } as CSSProperties) : undefined}
          >
            <Icon name={laneIcon[l]} cls="sm" />
            <span className="ell">{l === "mask" ? t("studio.effect.maskLane") : labels[l]}</span>
          </div>
        ))}
        {audio.map(({ bus }) => (
          <div
            key={bus}
            className={`vse-label vse-audio-row vse-audio-${bus}`}
            data-focused={bus === focusedBus}
            title={t(`studio.mix.${bus}`)}
          >
            <Icon name={audioIcons[bus]} cls="sm" />
            <span className="ell">
              {t(bus === "primary" ? "studio.mix.primary" : bus === "system" ? "studio.system" : "studio.background")}
            </span>
          </div>
        ))}
      </div>
      <div
        className="vse-overflow"
        ref={scroll}
        onScroll={(e) => {
          if (effects) setLeft(e.currentTarget.scrollLeft);
        }}
      >
        <fieldset
          className="vse-surface"
          aria-label={t("studio.edit.seek")}
          ref={surface}
          data-drag={guide?.lane}
          data-range={!!guide && guide.lane === "mask" && !guide.id}
          style={
            {
              width: percent(scale),
              "--tick": percent(step / total / 5),
              "--drag-from": guide ? percent(guide.left / total) : undefined,
              "--drag-length": guide ? percent(guide.width / total) : undefined,
            } as CSSProperties
          }
          tabIndex={-1}
          onPointerDown={start}
          onPointerMove={move}
          onPointerUp={(e) => {
            if (e.pointerId === pointer.current) release(true);
          }}
          onPointerCancel={(e) => {
            if (e.pointerId === pointer.current) release();
          }}
          onLostPointerCapture={(e) => {
            if (e.pointerId === pointer.current) release();
          }}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || pointer.current === null) return;
            e.preventDefault();
            e.stopPropagation();
            release();
          }}
        >
          <div className="vse-ruler">
            <input
              className="vse-scrubber"
              type="range"
              min={0}
              max={Math.round(total)}
              step={1}
              value={Math.round(at)}
              aria-label={t("studio.edit.seek")}
              aria-valuetext={timecode(at, locale)}
              disabled={blocked}
              onChange={(e) => seek(e.currentTarget.valueAsNumber)}
            />
            {marks}
          </div>
          {strips}
          <div className="vse-needle" style={{ left: percent((guide?.ms ?? at) / total) }} />
          {guide ? (
            <div className="vse-guide" style={{ left: `clamp(46px, ${percent(guide.ms / total)}, 100% - 46px)` }}>
              <time>
                {effects ? `${timecode(guide.ms, locale)} · ` : ""}
                {timecode(guide.value, locale)}
              </time>
            </div>
          ) : null}
        </fieldset>
      </div>
    </div>
  );
}
