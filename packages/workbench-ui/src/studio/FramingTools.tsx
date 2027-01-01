import {
  type StudioCamera,
  type StudioClip,
  type StudioCrop,
  type StudioTimeline,
  studioFullFrame,
  studioTimelineV2,
} from "@ramulus/core";
import { type PointerEvent, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { newId } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Slider } from "./EditorTools.tsx";
import { defaultCamera, duration, timecode } from "./timeline.ts";
import "./framing.css";

export function CropSurface({ onCommit }: { onCommit: (v: StudioCrop) => void }) {
  const t = useT();
  const origin = useRef<{ x: number; y: number; id: number } | undefined>(undefined);
  const [selection, setSelection] = useState<StudioCrop>();
  const point = (e: PointerEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const unit = (n: number) => Math.max(0, Math.min(1, n));
    return { x: unit((e.clientX - r.left) / r.width), y: unit((e.clientY - r.top) / r.height) };
  };
  const rect = (e: PointerEvent<HTMLButtonElement>) => {
    const a = origin.current;
    if (!a || a.id !== e.pointerId) return;
    const b = point(e);
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
  };
  const cancel = () => {
    origin.current = undefined;
    setSelection(undefined);
  };
  return (
    <button
      type="button"
      className="vse-crop-surface"
      aria-label={t("studio.crop.drag")}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return;
        e.stopPropagation();
        origin.current = { ...point(e), id: e.pointerId };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (origin.current) setSelection(rect(e));
      }}
      onLostPointerCapture={cancel}
      onPointerCancel={cancel}
      onPointerUp={(e) => {
        const box = rect(e);
        cancel();
        if (box && box.width >= 0.05 && box.height >= 0.05) onCommit(box);
      }}
    >
      {selection ? (
        <span
          style={{
            left: `${selection.x * 100}%`,
            top: `${selection.y * 100}%`,
            width: `${selection.width * 100}%`,
            height: `${selection.height * 100}%`,
          }}
        />
      ) : null}
    </button>
  );
}
function CropSliders({
  value = studioFullFrame,
  set,
}: {
  value: StudioCrop | undefined;
  set: (value: StudioCrop | undefined) => void;
}) {
  const t = useT();
  return (
    <>
      <Slider
        title={t("studio.crop.width")}
        unit="percent"
        min={0.05}
        max={1}
        step={0.005}
        value={value.width}
        change={(width) => set({ ...value, width, x: Math.min(value.x, 1 - width) })}
      />
      <Slider
        title={t("studio.crop.height")}
        unit="percent"
        min={0.05}
        max={1}
        step={0.005}
        value={value.height}
        change={(height) => set({ ...value, height, y: Math.min(value.y, 1 - height) })}
      />
      <Slider
        title={t("studio.crop.left")}
        unit="percent"
        min={0}
        max={Math.max(0, 1 - value.width)}
        step={0.005}
        value={value.x}
        change={(x) => set({ ...value, x })}
      />
      <Slider
        title={t("studio.crop.top")}
        unit="percent"
        min={0}
        max={Math.max(0, 1 - value.height)}
        step={0.005}
        value={value.y}
        change={(y) => set({ ...value, y })}
      />
      <button type="button" className="btn" onClick={() => set(undefined)}>
        {t("studio.crop.reset")}
      </button>
    </>
  );
}
type Props = { timeline: StudioTimeline; index: number; commit: (value: StudioTimeline) => void };
export function framingPatch(timeline: StudioTimeline, index: number, patch: Partial<StudioClip>) {
  const v = studioTimelineV2(timeline),
    c = v.clips[index];
  if (!c || c.locked) return timeline;
  return { ...v, clips: v.clips.with(index, { ...c, ...patch }) };
}
export function FrameCrop({
  timeline,
  index,
  commit,
  drawing,
  toggle,
}: Props & { drawing: boolean; toggle: () => void }) {
  const t = useT();
  const c = timeline.clips[index];
  if (!c || c.locked) return null;
  return (
    <Disclosure summary={t("studio.crop.title")} bodyClassName="vs-stack">
      <button type="button" className="btn" aria-pressed={drawing} onClick={toggle}>
        {t(drawing ? "common.cancel" : "studio.crop.drag")}
      </button>
      <small>{t("studio.crop.notice")}</small>
      <CropSliders value={c.crop} set={(crop) => commit(framingPatch(timeline, index, { crop }))} />
    </Disclosure>
  );
}

export function CameraTools({
  timeline,
  index,
  commit,
  now,
  seek,
}: Props & { now: () => number; seek: (v: number) => void }) {
  const t = useT(),
    locale = useLocale();
  const clip = timeline.clips[index];
  const [cueId, choose] = useState<string>();
  const [error, setError] = useState(false);
  if (!clip || clip.locked) return null;
  const cues = clip.cameraCues ?? [];
  const current = cues.find((cue) => cue.id === cueId);
  const cam: StudioCamera = current?.camera ?? clip.camera ?? defaultCamera;
  const setCues = (list: typeof cues) => {
    const sorted = list.slice().sort((a, b) => a.fromMs - b.fromMs);
    if (
      sorted.some(
        (c, i) =>
          c.fromMs >= c.toMs ||
          c.fromMs < clip.startMs ||
          c.toMs > clip.endMs ||
          c.fromMs < (sorted[i - 1]?.toMs ?? 0) ||
          (c.toMs - c.fromMs) / clip.rate < 1000 / timeline.fps,
      )
    ) {
      setError(true);
      return false;
    }
    setError(false);
    commit(framingPatch(timeline, index, { cameraCues: sorted }));
    return true;
  };
  const change = (value: Partial<StudioCamera>) => {
    const camera = { ...cam, ...value };
    if (current) setCues(cues.map((c) => (c.id === current.id ? { ...c, camera } : c)));
    else commit(framingPatch(timeline, index, { camera }));
  };
  return (
    <div className="vse-section">
      <strong>{t("studio.camera.cues")}</strong>
      <div className="vs-row">
        <button type="button" className="btn" aria-pressed={!current} onClick={() => choose(undefined)}>
          {t("studio.camera.base")}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            const fromMs = now(),
              id = newId("cue"),
              toMs = Math.min(
                clip.endMs,
                fromMs + 2000 * clip.rate,
                cues.find((c) => c.fromMs > fromMs)?.fromMs ?? Infinity,
              );
            if (
              setCues([
                ...cues,
                { id, fromMs, toMs, camera: { ...cam, layout: cam.layout === "hidden" ? "overlay" : "hidden" } },
              ])
            )
              choose(id);
          }}
        >
          {t("studio.camera.addCue")}
        </button>
      </div>
      {cues.map((c) => (
        <button
          key={c.id}
          type="button"
          className="btn"
          aria-pressed={c.id === cueId}
          onClick={() => {
            choose(c.id);
            seek(c.fromMs);
          }}
        >
          {timecode((c.fromMs - clip.startMs) / clip.rate, locale)} –{" "}
          {timecode((c.toMs - clip.startMs) / clip.rate, locale)} · {t(`studio.${c.camera.layout}`)}
        </button>
      ))}
      {error ? <small role="alert">{t("studio.camera.cueConflict")}</small> : null}
      {current ? (
        <>
          <div className="vs-row">
            {(["overlay", "split", "fullscreen", "hidden", "cutout"] as const).map((layout) => (
              <button
                className="btn"
                type="button"
                key={layout}
                aria-pressed={cam.layout === layout}
                onClick={() => change({ layout })}
              >
                {t(`studio.${layout}`)}
              </button>
            ))}
          </div>
          {(["fromMs", "toMs"] as const).map((k) => (
            <Slider
              key={k}
              title={t(k === "fromMs" ? "studio.in" : "studio.out")}
              value={(current[k] - clip.startMs) / clip.rate}
              unit="ms"
              min={0}
              max={duration(clip)}
              step={1}
              change={(v) =>
                setCues(cues.map((c) => (c.id === current.id ? { ...c, [k]: clip.startMs + v * clip.rate } : c)))
              }
            />
          ))}
          <button
            type="button"
            className="btn"
            aria-pressed={!!cam.mirror}
            onClick={() => change({ mirror: !cam.mirror })}
          >
            {t("studio.mirror")}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setCues(cues.filter((c) => c !== current));
              choose(undefined);
            }}
          >
            {t("common.delete")}
          </button>
        </>
      ) : null}
      <Slider
        title={t("studio.camera.brightness")}
        min={-0.5}
        max={0.5}
        step={0.01}
        value={cam.brightness ?? 0}
        change={(brightness) => change({ brightness })}
      />
      <Slider
        title={t("studio.camera.warmth")}
        min={-1}
        max={1}
        step={0.01}
        value={cam.warmth ?? 0}
        change={(warmth) => change({ warmth })}
      />
      <Disclosure summary={t("studio.camera.crop")} bodyClassName="vs-stack">
        <CropSliders value={cam.crop} set={(crop) => change({ crop })} />
      </Disclosure>
    </div>
  );
}
