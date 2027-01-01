import { type PointerEvent, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { DRAW_COLORS, type DrawPoint, type DrawStroke, type DrawTool, drawStrokeOnCtx } from "../drawing.ts";

const tools = [
  ["pen", "pen", "browser.drawPen"],
  ["rect", "square", "browser.drawRect"],
  ["ellipse", null, "media.lightbox.ellipse"],
  ["arrow", "arrowDiag", "browser.drawArrow"],
  ["highlight", "highlighter", "browser.drawHighlight"],
] as const;

const colors = [...DRAW_COLORS, "#ffffff"];
const widths = [2, 4, 7];
// A clear is a single history entry, so undo restores all preceding marks.
type History = { strokes: (DrawStroke | null)[]; cursor: number; exported: number };
const empty: History = { strokes: [], cursor: 0, exported: 0 };
const hasInk = (h: History) => Boolean(h.strokes[h.cursor - 1]);

export function useImageMarkup(index: number) {
  // Local to this open gallery. Duplicate attachment IDs can occur on separate slides.
  const [slides, setSlides] = useState(() => new Map<number, History>());
  const [editing, setEditing] = useState(false);
  const [tool, setTool] = useState<DrawTool>("pen");
  const [color, setColor] = useState<string>(DRAW_COLORS[0]);
  const [width, setWidth] = useState(4);
  const history = slides.get(index) ?? empty;
  const { strokes, cursor } = history;
  const update = useCallback(
    (change: (value: History) => History) => {
      setSlides((prev) => {
        const current = prev.get(index) ?? empty;
        const next = change(current);
        return current === next ? prev : new Map(prev).set(index, next);
      });
    },
    [index],
  );
  const add = useCallback(
    (stroke: DrawStroke | null) =>
      update((h) => ({
        strokes: [...h.strokes.slice(0, h.cursor), stroke],
        cursor: h.cursor + 1,
        exported: h.exported > h.cursor ? -1 : h.exported,
      })),
    [update],
  );
  const move = useCallback(
    (by: number) =>
      update((h) => {
        const cursor = Math.max(0, Math.min(h.strokes.length, h.cursor + by));
        return cursor === h.cursor ? h : { ...h, cursor };
      }),
    [update],
  );
  const exported = useCallback(
    () => update((h) => (h.strokes === strokes ? { ...h, exported: cursor } : h)),
    [update, strokes, cursor],
  );
  const otherDirty = [...slides].some(([i, h]) => i !== index && hasInk(h) && h.cursor !== h.exported);
  const marked = hasInk(history);
  const dirty = otherDirty || (marked && cursor !== history.exported);
  return {
    editing,
    setEditing,
    tool,
    setTool,
    color,
    setColor,
    width,
    setWidth,
    history,
    marked,
    add,
    move,
    exported,
    dirty,
    otherDirty,
  };
}

type Markup = ReturnType<typeof useImageMarkup>;

export function MarkupTools({ markup }: { markup: Markup }) {
  const t = useT();
  const { tool, color, width, history, move } = markup;
  return (
    <div className="img-lb-dock img-markup-tools" role="toolbar" aria-label={t("media.lightbox.markup")}>
      <div className="img-lb-group">
        {tools.map(([id, icon, label]) => (
          <button
            key={id}
            type="button"
            className="img-lb-btn"
            aria-pressed={tool === id}
            aria-label={t(label)}
            data-tip={t(label)}
            onClick={() => markup.setTool(id)}
          >
            {icon ? (
              <Icon name={icon} cls="sm" />
            ) : (
              <svg className="i sm" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="8" />
              </svg>
            )}
          </button>
        ))}
      </div>
      <span className="img-lb-sep" aria-hidden="true" />
      <div className="img-lb-group img-markup-format">
        {colors.map((value) => (
          <button
            className="img-lb-btn img-markup-color"
            type="button"
            key={value}
            aria-label={t("media.lightbox.ink", { color: value })}
            aria-pressed={color === value}
            onClick={() => markup.setColor(value)}
          >
            <span style={{ background: value }} />
          </button>
        ))}
        <span className="img-lb-sep" aria-hidden="true" />
        {widths.map((value) => {
          const label = t("media.lightbox.stroke", { width: value });
          return (
            <button
              className="img-lb-btn"
              type="button"
              key={value}
              aria-pressed={width === value}
              aria-label={label}
              data-tip={label}
              onClick={() => markup.setWidth(value)}
            >
              <span className="img-markup-size" style={{ width: value + 2, height: value + 2 }} />
            </button>
          );
        })}
      </div>
      <span className="img-lb-sep" aria-hidden="true" />
      <div className="img-lb-group">
        <button
          type="button"
          className="img-lb-btn"
          aria-label={t("common.undo")}
          data-tip={t("common.undo")}
          disabled={!history.cursor}
          onClick={() => move(-1)}
        >
          <Icon name="undo" cls="sm" />
        </button>
        <button
          type="button"
          className="img-lb-btn"
          aria-label={t("editor.redo")}
          data-tip={t("editor.redo")}
          disabled={history.cursor === history.strokes.length}
          onClick={() => move(1)}
        >
          <Icon name="redo" cls="sm" />
        </button>
        <button
          type="button"
          className="img-lb-btn"
          aria-label={t("browser.drawClear")}
          data-tip={t("browser.drawClear")}
          disabled={!markup.marked}
          onClick={() => markup.add(null)}
        >
          <Icon name="trash" cls="sm" />
        </button>
      </div>
    </div>
  );
}

// Points live in original image pixels. The stage rotates the entire mat, so
// a zoom, pan or viewport change never moves the marks relative to the image.
export function imagePoint(x: number, y: number, rotation: number, width: number, height: number): DrawPoint {
  const [u, v] =
    rotation === 90 ? [y, 1 - x] : rotation === 180 ? [1 - x, 1 - y] : rotation === 270 ? [1 - y, x] : [x, y];
  return { x: Math.max(0, Math.min(1, u)) * width, y: Math.max(0, Math.min(1, v)) * height };
}

function paint(ctx: CanvasRenderingContext2D, history: History, scale: number) {
  const first = history.cursor ? history.strokes.lastIndexOf(null, history.cursor - 1) + 1 : 0;
  for (let i = first; i < history.cursor; i++) {
    const stroke = history.strokes[i];
    if (stroke) drawStrokeOnCtx(ctx, stroke, scale, scale);
  }
}

export function markedPng(image: HTMLImageElement, history: History, rotation: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const w = image.naturalWidth,
      h = image.naturalHeight;
    if (!w || !h) throw new Error("Image is not ready");
    const out = document.createElement("canvas");
    out.width = rotation % 180 ? h : w;
    out.height = rotation % 180 ? w : h;
    const ctx = out.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.translate(-w / 2, -h / 2);
    ctx.drawImage(image, 0, 0, w, h);
    paint(ctx, history, 1);
    out.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Image export failed"))), "image/png");
  });
}

interface Drag {
  id: number;
  bounds: DOMRect;
  stroke: DrawStroke;
}

export function MarkupLayer({
  markup,
  width,
  height,
  rotation,
}: {
  markup: Markup;
  width: number;
  height: number;
  rotation: number;
}) {
  const { tool, color, width: weight, history, editing, add } = markup;
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<Drag | null>(null);
  const frame = useRef<number | null>(null);
  // Keep live painting bounded even for a very large original. Export replays
  // the paths directly into the full-resolution bitmap.
  const scale = Math.min(2, 2560 / Math.max(width, height));
  const redraw = useCallback(() => {
    frame.current = null;
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    paint(ctx, history, scale);
    if (drag.current) drawStrokeOnCtx(ctx, drag.current.stroke, scale, scale);
  }, [history, scale]);
  const cancel = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    drag.current = null;
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Changing tools' coordinate space or leaving drawing mode must cancel an unfinished drag.
  useLayoutEffect(() => {
    redraw();
    return cancel;
  }, [cancel, redraw, editing, rotation, width, height]);

  const point = (e: PointerEvent<HTMLCanvasElement>, bounds: DOMRect) =>
    imagePoint(
      (e.clientX - bounds.left) / bounds.width,
      (e.clientY - bounds.top) / bounds.height,
      rotation,
      width,
      height,
    );
  function down(e: PointerEvent<HTMLCanvasElement>) {
    e.stopPropagation();
    if (drag.current || e.button !== 0 || !e.isPrimary) return;
    const bounds = e.currentTarget.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const pixels = width / (rotation % 180 ? bounds.height : bounds.width);
    drag.current = {
      id: e.pointerId,
      bounds,
      stroke: {
        id: String(e.timeStamp),
        tool,
        color,
        width: Math.max(1, weight * pixels),
        points: [point(e, bounds)],
      },
    };
    frame.current = requestAnimationFrame(redraw);
  }
  function append(e: PointerEvent<HTMLCanvasElement>, end: boolean) {
    e.stopPropagation();
    const current = drag.current;
    if (!current || current.id !== e.pointerId) return;
    const { stroke, bounds } = current;
    const p = point(e, bounds);
    const last = stroke.points.at(-1);
    const free = stroke.tool === "pen" || stroke.tool === "highlight";
    if (!last || p.x !== last.x || p.y !== last.y) {
      if (free) stroke.points.push(p);
      else stroke.points[1] = p;
    }
    if (end) {
      cancel();
      if (free || stroke.points.length > 1) add(stroke);
      else redraw();
    } else if (frame.current === null) frame.current = requestAnimationFrame(redraw);
  }
  function interrupt(e: PointerEvent<HTMLCanvasElement>) {
    e.stopPropagation();
    if (drag.current?.id !== e.pointerId) return;
    cancel();
    redraw();
  }
  return (
    <canvas
      ref={canvas}
      className="img-markup-layer"
      data-editing={editing}
      width={Math.max(1, Math.round(width * scale))}
      height={Math.max(1, Math.round(height * scale))}
      onPointerDown={down}
      onPointerMove={(e) => append(e, false)}
      onPointerUp={(e) => append(e, true)}
      onLostPointerCapture={interrupt}
      onPointerCancel={interrupt}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    />
  );
}
