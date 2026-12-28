import { Fragment, type ReactNode, type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { markThreadScrollWrite } from "../shell/dock-thread.ts";

const WINDOW_THRESHOLD = 60;

export function viewportFor(element: HTMLElement) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return element.ownerDocument.scrollingElement as HTMLElement | null;
}

function lowerBound(offsets: readonly number[], value: number) {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((offsets[mid] ?? 0) < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function rowWindow(offsets: readonly number[], top: number, height: number) {
  // One viewport of overscan on either side, even during a fast fling.
  const count = offsets.length - 1;
  const start = Math.max(0, Math.min(count - 1, lowerBound(offsets, top - height) - 1));
  const end = Math.min(count, Math.max(start + 1, lowerBound(offsets, top + 2 * height)));
  return { start, end };
}

interface RangeState {
  start: number;
  end: number;
  pinned: string[];
  selecting: boolean;
}

interface RowKeys {
  length: number;
  at: (i: number) => string | undefined;
  indexOf: (key: string) => number;
  identity: object;
}
type RowInput<T> =
  | { items: readonly T[]; rowKey: (item: T) => string }
  | { items: { length: number; at: (i: number) => T | undefined; keys: RowKeys }; rowKey?: never };

/**
 * Normal-flow rows inside an existing scroller (including a virtualized thread
 * row). Keep direct children and their keys intact; only omitted runs get a
 * spacer, so disclosure CSS, selection and the outer scroll owner still work.
 * Each mounted list retains one height per current key, discarded on resize.
 */
export function MeasuredRows<T>({
  parent,
  items,
  rowKey,
  estimate,
  render,
  target,
  freshIds,
  enabled = true,
  listItems = false,
}: RowInput<T> & {
  parent: RefObject<HTMLElement | null>;
  listItems?: boolean;
  estimate: number;
  render: (item: T, index: number) => ReactNode;
  target?: string | null | undefined;
  freshIds?: ReadonlySet<string>;
  enabled?: boolean;
}) {
  const windowed = enabled && items.length > WINDOW_THRESHOLD;
  const keys = useMemo<RowKeys>(() => {
    if (!rowKey) return items.keys;
    const ids = items.map(rowKey);
    return {
      length: ids.length,
      at: (i) => (i >= 0 ? ids[i] : undefined),
      indexOf: (key) => ids.indexOf(key),
      identity: ids,
    };
  }, [items, rowKey]);
  const selectingAll = useRef(false);
  const resync = useRef<(() => void) | null>(null);
  const measurements = useRef({ sizes: new Map<string, number>(), gap: 0, width: 0 });
  const [attached, setAttached] = useState(false);
  const [revision, setRevision] = useState(0);
  const [range, setRange] = useState<RangeState>({ start: 0, end: 28, pinned: [], selecting: false });
  const previous = useRef<{ identity: object; revision: number; estimate: number; offsets: number[] } | null>(null);
  const offsets = useMemo(() => {
    const { sizes, gap } = measurements.current;
    const old = previous.current;
    const positions =
      old && old.identity === keys.identity && old.revision === revision && old.estimate === estimate
        ? old.offsets.slice(0, keys.length + 1)
        : [0];
    let total = positions.at(-1) ?? 0;
    for (let i = positions.length - 1; i < keys.length; i++) {
      const key = keys.at(i);
      total += (key === undefined ? estimate : (sizes.get(key) ?? estimate)) + gap;
      positions.push(total);
    }
    return positions;
  }, [estimate, keys, revision]);

  const windowIndexes = useMemo(() => {
    const selected = new Set<number>();
    const full = !windowed || range.selecting;
    const end = full ? keys.length : Math.min(range.end, keys.length);
    for (let i = full ? 0 : Math.min(range.start, Math.max(0, end - 1)); i < end; ++i) selected.add(i);
    if (!full) {
      // Native Tab enters the first row and Shift+Tab the last, even when
      // a restored or programmatic scroll has left both outside the window.
      selected.add(0);
      selected.add(keys.length - 1);
      for (const id of target ? [...range.pinned, target] : range.pinned) {
        const i = keys.indexOf(id);
        if (i >= 0) selected.add(i);
      }
    }
    return [...selected].sort((a, b) => a - b);
  }, [keys, range, target, windowed]);

  useLayoutEffect(() => {
    if (previous.current?.identity !== keys.identity && measurements.current.sizes.size) {
      const sizes = measurements.current.sizes;
      const keep = new Set(Array.from({ length: keys.length }, (_, i) => keys.at(i)));
      for (const key of sizes.keys()) if (!keep.has(key)) sizes.delete(key);
    }
    previous.current = { identity: keys.identity, revision, offsets, estimate };
  }, [keys, revision, offsets, estimate]);

  const children: ReactNode[] = [];
  let cursor = 0;
  const spacer = (end: number) => {
    if (end <= cursor) return;
    const height = (offsets[end] ?? 0) - (offsets[cursor] ?? 0) - measurements.current.gap;
    const Spacer = listItems ? "li" : "div";
    children.push(<Spacer key={`gap:${cursor}`} data-row-spacer="" aria-hidden="true" style={{ height }} />);
  };
  // Map the actual roots to their original indexes. A null row must not
  // pin the full group just because its neighbor has keyboard focus.
  let renderedIndexes: number[] | undefined;
  for (const [position, index] of windowIndexes.entries()) {
    const item = items.at(index);
    const content = item === undefined ? null : render(item, index);
    if (content == null || typeof content === "boolean") {
      renderedIndexes ??= windowIndexes.slice(0, position);
    } else {
      renderedIndexes?.push(index);
    }
    spacer(index);
    children.push(<Fragment key={`row:${keys.at(index)}`}>{content}</Fragment>);
    cursor = index + 1;
  }
  spacer(items.length);
  const indexes = renderedIndexes ?? windowIndexes;

  useLayoutEffect(() => {
    const list = parent.current;
    if (!windowed) return;
    // The parent's ref attaches after the child's first layout effect. Retry
    // in the same commit cycle so even a list mounted deep in a scrolled pane
    // fills its viewport before the browser paints.
    if (!list) {
      if (!attached) setAttached(true);
      return;
    }
    const viewport = viewportFor(list);
    if (!viewport) return;
    const doc = list.ownerDocument;
    const rows = Array.from(list.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && !el.hasAttribute("data-row-spacer"),
    );
    // Some entries intentionally render nothing. Never measure another row
    // in their place.
    const aligned = rows.length === indexes.length;
    const style = getComputedStyle(list);
    const geometry = () => {
      const rect = list.getBoundingClientRect();
      const frame = viewport.getBoundingClientRect();
      const scale = list.offsetWidth && rect.width ? rect.width / list.offsetWidth : 1;
      const padding = Number.parseFloat(style.paddingTop) || 0;
      return { top: (frame.top - rect.top) / scale - padding, height: frame.height / scale, scale };
    };
    const sync = () => {
      const { top, height } = geometry();
      if (!height) return;
      const { start, end } = rowWindow(offsets, top, height);
      const selection = doc.getSelection();
      const selecting =
        selectingAll.current ||
        (!aligned && list.contains(doc.activeElement)) ||
        Boolean(
          selection && !selection.isCollapsed && selection.rangeCount && selection.getRangeAt(0).intersectsNode(list),
        );
      const pinned: string[] = [];
      if (aligned) {
        rows.forEach((el, n) => {
          const i = indexes[n];
          if (i === undefined) return;
          const focus = el.contains(doc.activeElement);
          const motion =
            (i < start || i >= end) &&
            el
              .getAnimations?.({ subtree: true })
              .some(
                (animation) =>
                  animation.playState === "running" && animation.effect?.getTiming().iterations !== Infinity,
              );
          if (focus || motion || el.matches(":active, [data-retain-row]") || el.dataset.fresh === "true") {
            const key = keys.at(i);
            if (key) pinned.push(key);
            // Keep a keyboard path in both directions across a window edge.
            if (focus) {
              const prev = keys.at(i - 1),
                next = keys.at(i + 1);
              if (prev) pinned.push(prev);
              if (next) pinned.push(next);
            }
          }
        });
      }
      setRange((old) =>
        old.start === start &&
        old.end === end &&
        old.selecting === selecting &&
        old.pinned.length === pinned.length &&
        old.pinned.every((id, i) => id === pinned[i])
          ? old
          : { start, end, pinned, selecting },
      );
    };
    const measure = () => {
      const { top, height, scale } = geometry();
      if (!height || list.offsetWidth === 0) return;
      const memo = measurements.current;
      const layout = getComputedStyle(list);
      const gap = Number.parseFloat(layout.rowGap) || 0;
      // Margins of vertical flex items never collapse. A spacer must carry
      // them as well as the border box, including in the anchor correction.
      const flexColumn = layout.display.endsWith("flex") && layout.flexDirection === "column";
      let changed = memo.gap !== gap || memo.width !== list.offsetWidth;
      if (changed) {
        memo.width = list.offsetWidth;
        memo.gap = gap;
        memo.sizes.clear();
      }
      let correction = 0;
      if (aligned) {
        for (const [n, el] of rows.entries()) {
          const index = indexes[n];
          if (index === undefined) continue;
          const key = keys.at(index);
          if (key === undefined) continue;
          let measured = el.getBoundingClientRect().height / scale;
          if (!measured) continue;
          if (flexColumn) {
            const style = getComputedStyle(el);
            measured += (Number.parseFloat(style.marginTop) || 0) + (Number.parseFloat(style.marginBottom) || 0);
          }
          const prior = memo.sizes.get(key) ?? estimate;
          if (Math.abs(prior - measured) < 0.25) continue;
          memo.sizes.set(key, measured);
          changed = true;
          if ((offsets[index + 1] ?? Infinity) <= top) correction += measured - prior;
        }
      }
      if (changed) setRevision((n) => n + 1);
      if (
        correction &&
        top < (offsets.at(-1) ?? 0) &&
        !viewport.dataset.restoringAnchor &&
        viewport.dataset.pin !== "latest"
      ) {
        markThreadScrollWrite(viewport);
        viewport.scrollTop += correction;
      }
      sync();
    };
    // Let the browser choose the next control. A visually adjacent row can be
    // text only, so pinning its index alone can skip the next reachable action.
    const tabCrossesGap = (event: KeyboardEvent) => {
      if (!(event.target instanceof Element) || !list.contains(event.target)) return false;
      const target = event.target;
      const current = rows.find((row) => row.contains(target));
      if (!current) return false;
      const step = (el: Element) => (event.shiftKey ? el.previousElementSibling : el.nextElementSibling);
      const focusable = "a[href],button,input,select,textarea,summary,[tabindex],[contenteditable=true]";
      for (let el = step(current); el; el = step(el)) {
        if (el.hasAttribute("data-row-spacer")) return true;
        const controls = el.matches(focusable) ? [el] : el.querySelectorAll(focusable);
        for (const node of controls) {
          if (
            node instanceof HTMLElement &&
            node.tabIndex >= 0 &&
            !node.matches(":disabled") &&
            !node.closest("[inert]") &&
            node.getClientRects().length &&
            getComputedStyle(node).visibility === "visible"
          )
            return false;
        }
      }
      return false;
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const tab = event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey;
      if (tab) {
        if (!tabCrossesGap(event)) return;
      } else {
        if (
          !(event.ctrlKey || event.metaKey) ||
          event.key.toLowerCase() !== "a" ||
          (event.target instanceof Element &&
            event.target.closest("input, textarea, [contenteditable]:not([contenteditable=false])"))
        )
          return;
        if (event.target !== doc.body && event.target instanceof Node && !viewport.contains(event.target)) return;
        if (list.closest("[inert], [hidden], [aria-hidden=true]") || !geometry().height) return;
      }
      // Mount before native selection or focus traversal. Never move focus manually.
      selectingAll.current = true;
      flushSync(() => setRange((old) => ({ ...old, selecting: true })));
      selectingAll.current = false;
      // A prevented select-all or Tab out of the list can leave no selectionchange.
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (parent.current !== list) return;
          const current = doc.getSelection();
          if (!current || current.isCollapsed || !current.rangeCount || !current.getRangeAt(0).intersectsNode(list))
            resync.current?.();
        });
      }
    };
    resync.current = sync;
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(list);
    observer?.observe(viewport);
    for (const row of rows) observer?.observe(row);
    // Between focusout and focusin Chromium reports the body as active.
    // Releasing pinned rows then would unmount the native Tab destination.
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && list.contains(event.relatedTarget)) return;
      sync();
    };
    list.addEventListener("focusout", onFocusOut);
    const events = ["focusin", "transitionend", "animationend", "pointerup", "pointercancel"];
    for (const event of events) list.addEventListener(event, sync);
    viewport.addEventListener("scroll", sync, { passive: true });
    doc.addEventListener("selectionchange", sync);
    doc.addEventListener("keydown", keydown, true);
    return () => {
      resync.current = null;
      observer?.disconnect();
      list.removeEventListener("focusout", onFocusOut);
      for (const event of events) list.removeEventListener(event, sync);
      viewport.removeEventListener("scroll", sync);
      doc.removeEventListener("selectionchange", sync);
      doc.removeEventListener("keydown", keydown, true);
    };
  }, [attached, estimate, indexes, keys, offsets, parent, windowed]);

  // A timed entrance can finish without a scroll, resize or animationend
  // (including reduced motion). Recheck the pins without rebuilding observers.
  useLayoutEffect(() => {
    if (freshIds && range.pinned.some((id) => !freshIds.has(id))) resync.current?.();
  }, [freshIds, range.pinned]);

  return <>{children}</>;
}
