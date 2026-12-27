import {
  type StudioEffect,
  type StudioEffectSpan,
  type StudioTimeline,
  studioEffectRange,
  studioEffectSpans,
} from "@ramulus/core";
import { useMemo, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { newId } from "../state/ui-store.ts";
import type { Panel } from "./EditorInspector.tsx";
import {
  type Box,
  duplicateEffect,
  type Edge,
  type EffectRange,
  effectIndex,
  effectLimits,
  type Mask,
  retimeEffect,
  zoomAt,
} from "./effects.ts";
import { type segments, timecode } from "./timeline.ts";

type Editor = {
  timeline: StudioTimeline;
  clips: ReturnType<typeof segments>["spans"];
  panel: Panel;
  at: () => number;
  seek: (at: number) => void;
  open: (panel: Panel) => void;
  commit: (next: StudioTimeline, after?: () => void) => void;
  notify: (message: string) => void;
  selected: string | undefined;
  select: (id?: string) => void;
};

export function useEffectEditor(enabled: boolean, editor: Editor) {
  const { timeline, clips, panel, at, open, seek, commit, notify, selected, select } = editor;
  const t = useT(),
    locale = useLocale();
  const [range, setRange] = useState<EffectRange>();
  const [working, preview] = useState<StudioEffect>();
  const index = useMemo(() => (enabled ? effectIndex(timeline, clips) : undefined), [enabled, timeline, clips]);
  const previewId = useMemo(() => newId("preview"), []);
  const transient = useMemo(() => {
    if (!index || !working) return;
    const { model } = index;
    // A moving cover adds protection while the original stays in force until confirmation.
    const effects =
      working.kind === "cover"
        ? [...model.effects, { ...working, id: previewId }]
        : model.effects.map((e) => (e.id === working.id ? working : e));
    return { ...model, effects };
  }, [index, working, previewId]);
  if (!index) return;
  const { model, byId } = index;
  const selectedSpan = selected ? byId.get(selected) : undefined;
  const active =
    (panel === "mask" || panel === "zoom") && (selectedSpan?.effect.kind === "zoom") === (panel === "zoom")
      ? selectedSpan
      : undefined;
  const label = (span: StudioEffectSpan) => {
    const e = span.effect;
    const type = e.kind === "zoom" ? t("studio.zoom") : e.kind === "cover" ? t("studio.mask") : t("studio.highlight");
    return [
      type,
      `${timecode(span.startMs, locale, "ms")} – ${timecode(span.endMs, locale, "ms")}`,
      e.locked || index.locked(e) ? t("studio.effect.locked") : t("studio.effect.unlocked"),
      e.enabled === false ? t("studio.effect.disabled") : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  function choose(span: StudioEffectSpan, ms = span.startMs) {
    setRange(undefined);
    select(span.effect.id);
    open(span.effect.kind === "zoom" ? "zoom" : "mask");
    seek(ms);
    notify("");
  }
  function insert(effect: StudioEffect, ms?: number) {
    const next = { ...model, effects: [...model.effects, effect] };
    commit(next, () => {
      const created = studioEffectSpans(next).find((s) => s.effect.id === effect.id);
      if (created) choose(created, ms);
    });
  }
  const addZoom = (ms = at()) => {
    const result = zoomAt(index, ms, newId("zoom"));
    if (result.existing) choose(result.existing, ms);
    else if (result.effect) insert(result.effect, ms);
    else if (result.error === "gap")
      notify(
        t("studio.effect.gap") +
          " " +
          t("studio.effect.free") +
          " " +
          timecode(result.start, locale) +
          " – " +
          timecode(result.end, locale) +
          " (" +
          (result.end - result.start).toLocaleString(locale) +
          " ms)",
      );
    else notify(result.error === "locked" ? t("studio.effect.unlockFirst") : t("studio.effect.end"));
  };
  const setMaskRange = (value?: EffectRange) => {
    if (value) {
      const parts = studioEffectRange(model, value.startMs, value.endMs);
      const first = clips[index.byClip.get(parts[0]?.clipId ?? "") ?? -1];
      if (
        !first ||
        !parts.every(
          (p, i) =>
            clips[index.byClip.get(p.clipId) ?? -1]?.clip.take === first.clip.take &&
            (!i || p.fromMs === parts[i - 1]?.toMs),
        )
      ) {
        notify(
          t("studio.effect.bounds") +
            (first ? ` ${timecode(first.start, locale)} – ${timecode(first.end, locale)}` : ""),
        );
        return;
      }
      if (parts.some((p) => clips[index.byClip.get(p.clipId) ?? -1]?.clip.locked))
        return notify(t("studio.effect.unlockFirst"));
      seek(value.startMs);
    }
    notify("");
    setRange(value);
    select();
    open("mask");
  };
  const addMask = (kind: Mask["kind"], box: Box = { x: 0.2, y: 0.2, width: 0.3, height: 0.15 }) => {
    const ms = at();
    const current = clips.find((s) => s.start <= ms && ms < s.end);
    if (!current) return notify(t("studio.effect.end"));
    if (current.clip.locked) return notify(t("studio.effect.unlockFirst"));
    const start = range?.startMs ?? current.start,
      end = range?.endMs ?? current.end;
    insert(
      {
        ...box,
        kind,
        id: newId("mask"),
        origin: "manual",
        extent: range ? "range" : "clip",
        parts: studioEffectRange(model, start, end),
      },
      ms >= start && ms < end ? ms : start,
    );
  };
  const update = (effect: StudioEffect, ms?: number) => {
    const previous = byId.get(effect.id)?.effect;
    if (!previous || index.locked(previous) || (previous.locked && effect.locked))
      return notify(t("studio.effect.unlockFirst"));
    const updated: StudioEffect =
      previous.locked || previous.locked !== effect.locked ? effect : { ...effect, origin: "manual" };
    const effects = model.effects.map((e) => (e.id === effect.id ? updated : e));
    commit({ ...model, effects }, () => {
      select(updated.id);
      if (ms !== undefined) seek(ms);
    });
  };
  const editTime = (edge: Edge, value: number) => {
    if (!active) return;
    const { left, right, min, before, after } = effectLimits(index, active);
    const { startMs: a, endMs: b } = active;
    const lo = edge === "right" ? a + min : left;
    const hi = edge === "left" ? b - min : edge === "move" ? right - (b - a) : right;
    if (value < lo || value > hi) {
      const conflict = value < lo && edge !== "right" ? before : value > hi && edge !== "left" ? after : undefined;
      notify(
        (conflict
          ? `${t("studio.effect.collision")} · ${label(conflict)}`
          : `${t("studio.effect.bounds")} ${lo.toLocaleString(locale)} – ${hi.toLocaleString(locale)} ms`) +
          " · " +
          t("studio.effect.nearest") +
          " " +
          (value < lo ? lo : hi).toLocaleString(locale) +
          " ms",
      );
      return;
    }
    const startMs = edge === "right" ? a : value;
    const endMs = edge === "left" ? b : edge === "right" ? value : Math.min(right, value + (b - a));
    if (startMs === a && endMs === b) return;
    update(retimeEffect(model, active.effect, { startMs, endMs }), startMs);
  };
  const duplicate = () => {
    if (!active) return;
    const next = duplicateEffect(index, active, newId("effect"));
    if (next) insert(next);
    else notify(t("studio.effect.full"));
  };
  const remove = () => {
    if (!active || active.effect.locked || index.locked(active.effect)) return;
    commit({ ...model, effects: model.effects.filter((e) => e.id !== active.effect.id) }, () => select());
  };
  const toggleLock = () => {
    if (active) update({ ...active.effect, locked: !active.effect.locked });
  };
  const step = (dir: number) => {
    const current = active ? index.spans.indexOf(active) : -1;
    const next =
      current >= 0
        ? index.spans[current + dir]
        : dir > 0
          ? index.spans.find((s) => s.startMs >= at())
          : index.spans.findLast((s) => s.startMs <= at());
    const span = next ?? (dir > 0 ? index.spans[0] : index.spans.at(-1));
    if (span) choose(span);
  };
  return {
    index,
    active,
    range,
    label,
    choose,
    addZoom,
    addMask,
    setMaskRange,
    duplicate,
    update,
    editTime,
    remove,
    toggleLock,
    step,
    transient,
    preview,
    notify,
    restoreRange: setRange,
    clearRange: () => setRange(undefined),
  };
}

export type EffectEditor = NonNullable<ReturnType<typeof useEffectEditor>>;
