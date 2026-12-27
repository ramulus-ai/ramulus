import type { StudioCrop, StudioEffectSpan, studioZoomAt } from "@ramulus/core";
import { type CSSProperties, type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { type Box, type Grip, type Mask, moveBox } from "./effects.ts";
import { position } from "./timeline.ts";
import type { EffectEditor } from "./use-effect-editor.ts";

type MaskSpan = StudioEffectSpan & { effect: Mask };
type Gesture = {
  pointer: number;
  ms: number;
  index: EffectEditor["index"];
  origin: { x: number; y: number };
  grip: Grip;
  rect: DOMRect;
  base: Box;
  span: MaskSpan | undefined;
  hits: MaskSpan[];
  next?: Box;
};

const grips = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
const points = [0, 0.5, 1, 1, 1, 0.5, 0, 0];

export function MaskCanvas({
  editor,
  ms,
  zoom,
  crop,
  source,
}: {
  editor: EffectEditor;
  ms: number;
  zoom: ReturnType<typeof studioZoomAt>;
  crop: StudioCrop;
  source: { current: HTMLDivElement | null };
}) {
  const t = useT();
  const drag = useRef<Gesture | null>(null);
  const [preview, setPreview] = useState<Box>();
  const [captured, setCaptured] = useState(false);
  const masks = editor.index.masks.filter(
    (s): s is MaskSpan =>
      s.effect.kind !== "zoom" &&
      s.startMs <= ms &&
      ms < s.endMs &&
      (s.effect.enabled !== false || editor.active?.effect.id === s.effect.id),
  );
  const chosen = masks.find((s) => s.effect.id === editor.active?.effect.id);
  const fixed = (s: MaskSpan) => s.effect.locked || editor.index.locked(s.effect);
  const cancel = useCallback(() => {
    drag.current = null;
    setCaptured(false);
    setPreview(undefined);
  }, []);
  useEffect(() => {
    // A range change, seek or timeline edit invalidates source coordinates.
    const d = drag.current;
    if (d && (d.index !== editor.index || d.ms !== ms)) cancel();
  }, [editor.index, ms, cancel]);
  useEffect(() => {
    window.addEventListener("blur", cancel);
    window.addEventListener("resize", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      window.removeEventListener("resize", cancel);
    };
  }, [cancel]);
  const start = (e: PointerEvent<HTMLButtonElement>) => {
    if (!source.current || !e.isPrimary || e.button !== 0 || drag.current) return;
    const rect = source.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const origin = position(e.clientX, e.clientY, rect);
    const hits = masks.filter(
      ({ effect: m }) => origin.x >= m.x && origin.x <= m.x + m.width && origin.y >= m.y && origin.y <= m.y + m.height,
    );
    const handle = (e.target as HTMLElement).closest<HTMLElement>("[data-grip]")?.dataset.grip as Grip | undefined;
    // With no selection a drag can start inside an existing box. A tap
    // still cycles through every overlapping mask, including locked ones.
    const span = chosen && (handle || hits.includes(chosen)) ? chosen : undefined;
    const grip = handle ?? (span ? "move" : "draw");
    const base = span?.effect ?? { ...origin, width: 0, height: 0 };
    drag.current = { pointer: e.pointerId, ms, index: editor.index, rect, origin, grip, span, hits, base };
    setCaptured(true);
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId || (d.span && fixed(d.span))) return;
    const p = position(e.clientX, e.clientY, d.rect);
    const dx = p.x - d.origin.x,
      dy = p.y - d.origin.y;
    if (!d.next && Math.hypot(dx * d.rect.width, dy * d.rect.height) < 2) return;
    d.next = moveBox(d.base, d.grip, dx, dy);
    setPreview(d.next);
  };
  const finish = (e: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    cancel();
    if (d.next?.width && d.next.height) {
      if (d.span) editor.update({ ...d.span.effect, ...d.next });
      else editor.addMask("cover", d.next);
    } else if (d.hits.length) {
      const i = d.hits.findIndex((s) => s.effect.id === chosen?.effect.id);
      const next = d.hits[i > 0 ? i - 1 : d.hits.length - 1];
      if (next) editor.choose(next, ms);
    }
  };
  const box = preview ?? chosen?.effect;
  const transform = (r: Box) => ({
    left: `${(zoom.x + ((r.x - crop.x) / crop.width - zoom.x) * zoom.scale) * 100}%`,
    top: `${(zoom.y + ((r.y - crop.y) / crop.height - zoom.y) * zoom.scale) * 100}%`,
    width: `${(r.width / crop.width) * zoom.scale * 100}%`,
    height: `${(r.height / crop.height) * zoom.scale * 100}%`,
  });
  return (
    <button
      type="button"
      className="vse-hit vse-box-editor"
      data-focus="true"
      data-drag={captured ? "mask" : undefined}
      aria-label={t("studio.effect.draw")}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !drag.current) return;
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }}
    >
      {box ? (
        <span
          className="vse-box"
          data-cover={!!preview && drag.current?.span?.effect.kind !== "highlight"}
          style={transform(box)}
        >
          {chosen && !fixed(chosen) && !preview
            ? grips.map((grip, i) => (
                <i
                  aria-hidden="true"
                  key={grip}
                  data-grip={grip}
                  style={
                    {
                      left: `${(points[i] ?? 0) * 100}%`,
                      top: `${(points[(i + 6) % 8] ?? 0) * 100}%`,
                      cursor: `${grip}-resize`,
                    } as CSSProperties
                  }
                />
              ))
            : null}
        </span>
      ) : null}
    </button>
  );
}
