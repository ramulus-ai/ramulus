import type { ConversationState } from "@ramulus/client";
import { type KeyboardEvent, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import { usePresence } from "../ui/use-presence.ts";
import { readTurnBookmarks } from "./model/turn-navigation.ts";
import { TurnHandle, TurnScrubber } from "./TouchTurnNavigation.tsx";
import { TurnPreviewCard } from "./TurnPreview.tsx";

const STEP = 12;
const VISIBLE = 21;

interface TurnNavigatorProps {
  agentId: string;
  scope: string;
  conversation: ConversationState;
  reading: number | undefined;
  live: boolean;
  onJump: (index: number) => void;
}

export const TurnNavigator = memo(function TurnNavigator({
  agentId,
  scope,
  conversation,
  reading,
  live,
  onJump,
}: TurnNavigatorProps) {
  const t = useT();
  const { overlays } = useShell();
  const root = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const storageKey = `ramulus.turn-bookmarks.v1:${scope}`;
  const [marks, setMarks] = useState(() => readTurnBookmarks(storageKey));
  const ids = useMemo(() => new Map(conversation.turns.map((turn) => [turn.index, turn.id])), [conversation.turns]);
  const bookmarks = useMemo(
    () => new Map([...marks].filter(([index, id]) => !ids.has(index) || ids.get(index) === id)),
    [marks, ids],
  );
  const newest = conversation.turns.at(-1)?.index ?? 0;
  // A jump to a historical page replaces the window. Retain the known extent so the way back stays visible.
  const [extent, setExtent] = useState(newest);
  const lastBookmark = useMemo(() => {
    let last = 0;
    for (const index of bookmarks.keys()) last = Math.max(last, index);
    return last;
  }, [bookmarks]);
  const count = conversation.hasNewer ? Math.max(extent, newest, lastBookmark) : newest;
  if (extent !== count) setExtent(count);
  const current = Math.min(count, reading || newest);
  const [preview, setPreview] = useState({ index: current, open: false, touch: false });
  const { open, touch } = preview;
  const selected = Math.min(count, preview.index);
  const presence = usePresence(open);
  const [scroll, setScroll] = useState(0);
  const [offset, setOffset] = useState(0);
  const focusAfterScroll = useRef(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const sync = (e: StorageEvent) => {
      if (e.key === storageKey || e.key === null) setMarks(readTurnBookmarks(storageKey));
    };
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("storage", sync);
      clearTimeout(leaveTimer.current);
    };
  }, [storageKey]);

  const toggle = (id: string) => {
    const next = readTurnBookmarks(storageKey);
    if (next.get(selected) === id) next.delete(selected);
    else next.set(selected, id);
    try {
      if (next.size) localStorage.setItem(storageKey, JSON.stringify([...next]));
      else localStorage.removeItem(storageKey);
      setMarks(next);
    } catch {
      overlays.toast(t("thread.bookmarkError"), { kind: "err" });
    }
  };
  const close = useCallback(() => {
    clearTimeout(leaveTimer.current);
    focusAfterScroll.current = false;
    setPreview((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, []);
  const jump = (index: number) => {
    if (!live && !ids.has(index)) return;
    close();
    onJump(index);
  };

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      if (root.current?.contains(document.activeElement)) {
        const button = touch ? handle.current : track.current?.querySelector<HTMLButtonElement>('[tabindex="0"]');
        button?.focus({ preventScroll: true });
      }
      close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [open, touch, close]);

  const active = open && !touch ? selected : current;
  // Bound DOM work even for years of history. Use the rail's own scroll range, never the transcript's.
  const first = Math.max(1, Math.floor(scroll / STEP) - 3);
  const last = Math.min(count, first + VISIBLE + 7);
  useLayoutEffect(() => {
    const el = track.current;
    if (!el) return;
    const position = () => {
      const height = el.clientHeight;
      // A resize can replace the hover track with the touch control while a card is open.
      if (open && (touch ? height : !height && handle.current?.offsetWidth)) {
        close();
        return;
      }
      if (!height) return;
      const y = (active - 0.5) * STEP;
      if (!open || y < el.scrollTop || y > el.scrollTop + height) {
        el.scrollTop = y - height / 2;
        setScroll(el.scrollTop);
      }
      if (open) setOffset(y - el.scrollTop - height / 2);
    };
    position();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(position);
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, open, touch, close]);

  useLayoutEffect(() => {
    if (!open || !focusAfterScroll.current || active < first || active > last) return;
    focusAfterScroll.current = false;
    track.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus({ preventScroll: true });
  }, [active, first, last, open]);

  const keyDown = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement) return;
    const focused = event.target instanceof HTMLElement ? Number(event.target.dataset.index) : 0;
    const index = focused || (open ? selected : current);
    const next =
      event.key === "Home"
        ? 1
        : event.key === "End"
          ? count
          : event.key === "ArrowUp"
            ? index - 1
            : event.key === "ArrowDown"
              ? index + 1
              : null;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    const fromHandle = event.target === handle.current || (open && touch);
    focusAfterScroll.current = !fromHandle;
    setPreview({ index: Math.min(count, Math.max(1, next)), open: true, touch: fromHandle });
  };

  const previewTouch = (index: number) => setPreview({ index, open: true, touch: true });
  const ticks = [];
  for (let index = first; index <= last; index++) {
    const saved = bookmarks.has(index);
    const line = t("context.consumerJumpTip", { n: index });
    ticks.push(
      <button
        key={index}
        type="button"
        className="turn-tick"
        style={{ height: STEP }}
        data-index={index}
        data-saved={saved || undefined}
        data-distance={open ? Math.abs(selected - index) : undefined}
        tabIndex={index === active ? 0 : -1}
        aria-current={index === current ? "location" : undefined}
        aria-label={saved ? `${line} · ${t("thread.bookmarked")}` : line}
        aria-disabled={!live && !ids.has(index)}
        onPointerDown={(e) => e.preventDefault()}
        onPointerEnter={(e) => {
          if (e.pointerType !== "touch") setPreview({ index, open: true, touch: false });
        }}
        onFocus={() => setPreview({ index, open: true, touch: false })}
        onClick={() => jump(index)}
      >
        <span />
      </button>,
    );
  }
  return (
    <nav
      className="turn-nav"
      ref={root}
      aria-label={t("thread.navigation")}
      data-open={open}
      data-touch={touch}
      onKeyDown={keyDown}
      onPointerEnter={() => clearTimeout(leaveTimer.current)}
      onPointerLeave={(event) => {
        if (open && !touch && event.pointerType !== "touch") {
          // Allow diagonal travel from the first or last tick into the card.
          leaveTimer.current = setTimeout(close, 100);
        }
      }}
      onBlur={(event) => {
        // Tapping a disabled step or reaching a boundary can blur the button
        // without leaving the card. Outside taps are handled by pointerdown.
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close();
      }}
    >
      <div
        className="turn-track"
        ref={track}
        style={{ height: Math.min(count, VISIBLE) * STEP }}
        onScroll={(event) => setScroll(event.currentTarget.scrollTop)}
      >
        <div style={{ height: count * STEP, paddingTop: (first - 1) * STEP }}>{ticks}</div>
      </div>
      <TurnHandle
        ref={handle}
        index={open && touch ? selected : current}
        count={count}
        bookmarks={bookmarks}
        open={open && touch}
        onPreview={previewTouch}
        onClose={close}
      />
      {presence.mounted && (
        <div
          className="turn-pop"
          style={{ top: touch ? undefined : `clamp(min(50%, 76px), calc(50% + ${offset}px), max(50%, 100% - 76px))` }}
          data-state={presence.state}
          inert={!open}
        >
          <div className="turn-preview">
            <TurnPreviewCard
              key={selected}
              index={selected}
              agentId={agentId}
              conversation={conversation}
              scope={scope}
              bookmark={bookmarks.get(selected)}
              live={live}
              open={open}
              onBookmark={toggle}
              onJump={() => jump(selected)}
            />
            {touch && <TurnScrubber index={selected} count={count} bookmarks={bookmarks} onPreview={previewTouch} />}
          </div>
        </div>
      )}
    </nav>
  );
});
