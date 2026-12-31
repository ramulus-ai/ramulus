import { type PointerEvent, type Ref, useMemo, useRef } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";

interface TouchTurns {
  index: number;
  count: number;
  bookmarks: ReadonlyMap<number, string>;
  onPreview: (index: number) => void;
}

const DRAG_STEP = 24;
const TICKS = Array.from({ length: 33 }, (_, slot) => slot);

/** The handle moves one turn at a time. The ruler below the preview spans the full history. */
export function TurnHandle({
  ref,
  index,
  count,
  bookmarks,
  open,
  onPreview,
  onClose,
}: TouchTurns & { ref: Ref<HTMLButtonElement>; open: boolean; onClose: () => void }) {
  const t = useT();
  const drag = useRef<{ id: number; origin: number; y: number; wasOpen: boolean; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const cancel = (event: PointerEvent<HTMLButtonElement>) => {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    drag.current = null;
    if (start.moved) {
      if (start.wasOpen) onPreview(start.origin);
      else onClose();
    }
  };
  const first = Math.max(1, Math.min(count - 4, index - 2));
  return (
    <button
      className="turn-handle"
      type="button"
      ref={ref}
      aria-label={t("thread.navigation")}
      aria-expanded={open}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        suppressClick.current = false;
        drag.current = { id: event.pointerId, origin: index, y: event.clientY, wasOpen: open, moved: false };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.id !== event.pointerId) return;
        const steps = Math.round((event.clientY - start.y) / DRAG_STEP);
        if (!steps && !start.moved) return;
        start.moved = true;
        const next = Math.min(count, Math.max(1, start.origin + steps));
        // Reverse immediately even if the finger has travelled beyond an end.
        if (next !== start.origin + steps) start.y = event.clientY - (next - start.origin) * DRAG_STEP;
        if (!open || next !== index) onPreview(next);
      }}
      onPointerUp={(event) => {
        if (drag.current?.id !== event.pointerId) return;
        // Some browsers still synthesize a click after a captured drag.
        suppressClick.current = drag.current.moved;
        drag.current = null;
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onClick={(event) => {
        if (suppressClick.current && event.detail) return;
        if (open) onClose();
        else onPreview(index);
      }}
    >
      <span aria-hidden="true">
        {Array.from({ length: Math.min(count, 5) }, (_, i) => {
          const turn = first + i;
          return <i key={turn} data-current={turn === index} data-saved={bookmarks.has(turn)} />;
        })}
      </span>
    </button>
  );
}

export function TurnScrubber({ index, count, bookmarks, onPreview }: TouchTurns) {
  const t = useT();
  const locale = useLocale();
  const ruler = useRef<HTMLSpanElement>(null);
  const tap = useRef<{ x: number; y: number; id: number } | null>(null);
  // Only the illustration is sampled. The native slider and arrows retain every turn.
  const slots = Math.min(count, TICKS.length);
  const scale = (slots - 1) / Math.max(1, count - 1);
  const saved = useMemo(() => {
    const dots = new Map<number, number>();
    for (const turn of bookmarks.keys()) {
      const slot = Math.round((turn - 1) * scale);
      const other = dots.get(slot);
      if (other === undefined || Math.abs((turn - 1) * scale - slot) < Math.abs((other - 1) * scale - slot)) {
        dots.set(slot, turn);
      }
    }
    return dots;
  }, [bookmarks, scale]);
  const position = Math.round((index - 1) * scale);
  const label = t("context.turnLabel", { n: index });
  return (
    <div className="turn-stepper">
      <button
        type="button"
        className="ibtn"
        aria-label={t("thread.jumpPrevTurn")}
        disabled={index <= 1}
        onClick={() => onPreview(index - 1)}
      >
        <Icon name="chev" />
      </button>
      <div className="turn-scrubber" style={{ maxWidth: slots * 28 }}>
        <span className="num" aria-hidden="true">
          <strong>{index.toLocaleString(locale)}</strong> / {count.toLocaleString(locale)}
        </span>
        <span className="turn-ruler" ref={ruler} aria-hidden="true">
          {TICKS.slice(0, slots).map((slot) => (
            <i key={slot} data-distance={Math.abs(slot - position)} data-saved={saved.has(slot) || undefined} />
          ))}
        </span>
        <input
          type="range"
          min={1}
          max={count}
          value={index}
          aria-label={t("thread.navigation")}
          aria-valuetext={bookmarks.has(index) ? `${label} · ${t("thread.bookmarked")}` : label}
          onPointerDown={(event) => {
            if (event.isPrimary) tap.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
          }}
          onPointerMove={(event) => {
            const start = tap.current;
            if (start?.id === event.pointerId && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6) {
              tap.current = null;
            }
          }}
          onPointerCancel={() => {
            tap.current = null;
          }}
          onPointerUp={(event) => {
            const start = tap.current;
            if (start?.id !== event.pointerId) return;
            tap.current = null;
            // A tap inside the native thumb can leave its value unchanged. Hit-test the
            // actual dot so it also works for an adjacent or grouped bookmark.
            if (!saved.size) return;
            const bounds = ruler.current?.getBoundingClientRect();
            if (!bounds?.width) return;
            const mark = saved.get(Math.round(((start.x - bounds.left) / bounds.width) * (slots - 1)));
            if (mark !== undefined && mark !== event.currentTarget.valueAsNumber) onPreview(mark);
          }}
          onChange={(event) => onPreview(event.currentTarget.valueAsNumber)}
        />
      </div>
      <button
        type="button"
        className="ibtn"
        aria-label={t("thread.jumpNextTurn")}
        disabled={index >= count}
        onClick={() => onPreview(index + 1)}
      >
        <Icon name="chev" />
      </button>
    </div>
  );
}
