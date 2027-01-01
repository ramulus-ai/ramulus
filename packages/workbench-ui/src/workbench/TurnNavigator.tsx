import type { ConversationState } from "@ramulus/client";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createStore, type StoreApi, useStore } from "zustand";
import { useT } from "../i18n.tsx";
import { reobserveOnTabMove, useShell } from "../shell/context.ts";
import { usePresence } from "../ui/use-presence.ts";
import type { Entry } from "./model/entries.ts";
import { readTurnBookmarks, turnPreview } from "./model/turn-navigation.ts";
import { TurnHandle, TurnScrubber } from "./TouchTurnNavigation.tsx";
import { TurnPreviewCard, TurnPreviewContent } from "./TurnPreview.tsx";

const STEP = 8;
const VISIBLE = 21;
const idle = createStore<string | null>(() => null);
// Move shared row boundaries outwards from the preview. The centre stays under
// the pointer, adjacent buttons meet, and distant marks stay put. One empty
// step at either end absorbs the spread without changing the scroll range.
const SPREAD = [3, 5, 6, 6, 5, 4, 3, 2, 1];
function spread(distance: number) {
  return Math.sign(distance) * (SPREAD[Math.floor(Math.abs(distance))] ?? 0);
}

interface TurnNavigatorProps {
  agentId?: string | undefined;
  scope: string;
  conversation: ConversationState;
  viewportRef: RefObject<HTMLElement | null>;
  hidden?: boolean;
  reading: number | undefined;
  scrollingEntry?: StoreApi<string | null> | undefined;
  entries?: readonly Entry[];
  live: boolean;
  onJump: (index: number) => void;
}

export const TurnNavigator = memo(function TurnNavigator({
  agentId,
  scope,
  conversation,
  entries,
  ...props
}: TurnNavigatorProps) {
  const byIndex = useMemo(() => new Map(conversation.turns.map((turn) => [turn.index, turn])), [conversation.turns]);
  // Build only on the first scroll through this snapshot. Moving between
  // several rows of the same turn does not render the rail or the transcript.
  const selectTurn = useMemo(() => {
    let positions: Map<string, string> | undefined;
    const indexes = new Map(conversation.turns.map((turn) => [turn.id, turn.index]));
    return (id: string | null) => {
      if (!id) return;
      if (!positions) {
        positions = new Map();
        for (const item of conversation.items) positions.set(item.id, item.turnId);
        for (const entry of entries ?? []) {
          if ("turn" in entry) positions.set(entry.id, entry.turn.id);
          else if ("turnId" in entry) positions.set(entry.id, entry.turnId);
        }
      }
      return indexes.get(positions.get(id) ?? "");
    };
  }, [conversation.items, conversation.turns, entries]);
  return (
    <TurnRail
      {...props}
      turns={conversation.turns}
      selectTurn={selectTurn}
      hasNewer={!!conversation.hasNewer}
      storageKey={agentId ? `ramulus.turn-bookmarks.v1:${scope}` : undefined}
      renderPreview={(preview) => {
        const turn = byIndex.get(preview.index);
        if (!agentId)
          return (
            turn && (
              <TurnPreviewContent
                key={turn.id}
                {...preview}
                live={turn.status === "running"}
                preview={turnPreview(turn, conversation.items)}
              />
            )
          );
        return (
          <TurnPreviewCard
            key={preview.index}
            {...preview}
            agentId={agentId}
            scope={scope}
            turn={turn}
            items={conversation.items}
            live={props.live}
          />
        );
      }}
    />
  );
});

interface TurnRailProps
  extends Pick<TurnNavigatorProps, "viewportRef" | "hidden" | "reading" | "live" | "onJump" | "scrollingEntry"> {
  turns: readonly { index: number; id: string }[];
  selectTurn: (id: string | null) => number | undefined;
  hasNewer?: boolean;
  storageKey?: string | undefined;
  renderPreview: (props: {
    index: number;
    bookmark: string | undefined;
    open: boolean;
    hovering: boolean;
    onBookmark: (id: string) => void;
    onJump: () => void;
  }) => ReactNode;
}

export function TurnRail(props: TurnRailProps) {
  // The scoped reader outlives its controls. Hiding a tab, searching, or rotating
  // into phone layout should dismiss a preview without losing the known tail.
  const { turns, hasNewer, hidden, viewportRef } = props;
  const newest = turns.at(-1)?.index ?? 0;
  const [extent, setExtent] = useState(newest);
  const count = hasNewer ? Math.max(extent, newest) : newest;
  if (extent !== count) setExtent(count);
  const eligible = !hidden && count >= 2;
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!eligible || !el) return;
    // A wide window can still contain a narrow split or a very short reader.
    // The 760px column breakpoint leaves no gutter for the expanded marks.
    const measure = () => {
      const { offsetWidth: width, offsetHeight: height } = el;
      if (width && height) setCompact(width <= 760 || height < 320);
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [eligible, viewportRef]);
  if (!eligible || compact) return null;
  return <TurnControls {...props} extent={count} />;
}

function TurnControls({
  turns,
  hasNewer,
  storageKey,
  renderPreview,
  extent,
  reading,
  scrollingEntry,
  selectTurn,
  live,
  onJump,
}: TurnRailProps & { extent: number }) {
  const t = useT();
  const { overlays } = useShell();
  const root = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLButtonElement>(null);

  const [marks, setMarks] = useState(() => (storageKey ? readTurnBookmarks(storageKey) : new Map<number, string>()));
  const ids = useMemo(() => new Map(turns.map((turn) => [turn.index, turn.id])), [turns]);
  const scrolling = useStore(scrollingEntry ?? idle, selectTurn);
  const bookmarks = useMemo(
    () => new Map([...marks].filter(([index, id]) => !ids.has(index) || ids.get(index) === id)),
    [marks, ids],
  );
  const newest = turns.at(-1)?.index ?? 0;
  const lastBookmark = useMemo(() => {
    let last = 0;
    for (const index of bookmarks.keys()) last = Math.max(last, index);
    return last;
  }, [bookmarks]);
  const count = hasNewer ? Math.max(extent, lastBookmark) : newest;
  const current = Math.min(count, scrolling ?? reading ?? newest);
  const [preview, setPreview] = useState<{ index: number; open: boolean; source: "pointer" | "keyboard" | "touch" }>({
    index: current,
    open: false,
    source: "pointer",
  });
  const { open, source } = preview;
  const touch = source === "touch";
  const selected = Math.min(count, preview.index);
  const presence = usePresence(open);
  const [scroll, setScroll] = useState(0);
  const [trackHeight, setTrackHeight] = useState(0);
  const focusAfterScroll = useRef(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!storageKey) return () => clearTimeout(leaveTimer.current);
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
    const next = storageKey ? readTurnBookmarks(storageKey) : new Map(marks);
    if (next.get(selected) === id) next.delete(selected);
    else next.set(selected, id);
    try {
      if (storageKey) {
        if (next.size) localStorage.setItem(storageKey, JSON.stringify([...next]));
        else localStorage.removeItem(storageKey);
      }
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
    const measure = () => {
      const height = el.clientHeight;
      // A resize can replace the hover track with the touch control while a card is open.
      if (open && (touch ? height : !height && handle.current?.offsetWidth)) {
        close();
        return;
      }
      setTrackHeight(height);
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    const stopMove = reobserveOnTabMove(el, observer);
    return () => {
      stopMove?.();
      observer.disconnect();
    };
  }, [open, touch, close]);

  const center = (active + 0.5) * STEP;
  const offset = center - scroll - trackHeight / 2;
  useLayoutEffect(() => {
    const el = track.current;
    if (!el || !trackHeight || (open && source !== "keyboard")) return;
    // Never move a hovered tick out from under a stationary pointer.
    const top = el.scrollTop;
    if (open && center >= top + STEP && center <= top + trackHeight - STEP) return;
    const next = Math.max(0, Math.min((count + 2) * STEP - trackHeight, center - trackHeight / 2));
    if (next !== top) el.scrollTop = next;
    setScroll(next);
  }, [center, count, open, source, trackHeight]);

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
    setPreview({ index: Math.min(count, Math.max(1, next)), open: true, source: fromHandle ? "touch" : "keyboard" });
  };

  const previewTouch = (index: number) => setPreview({ index, open: true, source: "touch" });
  const previewPointer = (index: number) => {
    if (!open || source !== "pointer" || index !== selected) setPreview({ index, open: true, source: "pointer" });
  };
  const labels = useMemo(
    () =>
      Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => t("context.consumerJumpTip", { n: first + i })),
    [first, last, t],
  );
  const ticks = [];
  for (let index = first; index <= last; index++) {
    const saved = bookmarks.has(index);
    const line = labels[index - first];
    const distance = index - selected;
    const start = open ? spread(distance - 0.5) : 0;
    const end = open ? spread(distance + 0.5) : 0;
    ticks.push(
      <button
        key={index}
        type="button"
        className="turn-tick"
        style={{ top: index * STEP + start, height: STEP + end - start }}
        data-index={index}
        data-saved={saved || undefined}
        data-distance={open ? Math.abs(distance) : undefined}
        tabIndex={index === active ? 0 : -1}
        aria-current={index === current ? "location" : undefined}
        aria-label={saved ? `${line} · ${t("thread.bookmarked")}` : line}
        aria-disabled={!live && !ids.has(index)}
        onPointerDown={(e) => e.preventDefault()}
        onPointerMove={(e) => {
          if (e.pointerType !== "touch" && !e.buttons) previewPointer(index);
        }}
        onWheel={() => previewPointer(index)}
        onPointerEnter={(e) => {
          // Follow a wheel sweep, but never reopen after a jump or steal
          // keyboard selection when the rail scrolls under the pointer.
          if (open && source === "pointer" && e.pointerType !== "touch" && !e.buttons) previewPointer(index);
        }}
        onFocus={() => setPreview({ index, open: true, source: "keyboard" })}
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
          // Without a card there is nothing to travel to. A grace period
          // here would let a passing pointer start a read after it left.
          if (!event.currentTarget.querySelector(".turn-preview-copy")) {
            close();
            return;
          }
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
        style={{ height: (Math.min(count, VISIBLE) + 2) * STEP }}
        onScroll={(event) => setScroll(event.currentTarget.scrollTop)}
      >
        <div className="turn-scale" style={{ height: (count + 2) * STEP }}>
          {ticks}
        </div>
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
            {renderPreview({
              index: selected,
              bookmark: bookmarks.get(selected),
              open,
              hovering: source === "pointer",
              onBookmark: toggle,
              onJump: () => jump(selected),
            })}
            {touch && <TurnScrubber index={selected} count={count} bookmarks={bookmarks} onPreview={previewTouch} />}
          </div>
        </div>
      )}
    </nav>
  );
}
