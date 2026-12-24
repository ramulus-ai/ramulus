import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { useUi } from "../state/ui-store.ts";

const VIRTUALIZE_THRESHOLD = 60;
// Keep a buffer on either side for keyboard navigation and short scrolls.
const OVERSCAN = 6;

export function InspectorTreeRows<T>({
  items,
  itemKey,
  renderItem,
  scrollRef,
  savedTop,
  visible,
  revealPath,
}: {
  items: readonly T[];
  itemKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  scrollRef: RefObject<HTMLDivElement | null>;
  savedTop: number;
  visible: boolean;
  revealPath?: string | null;
}) {
  const density = useUi((s) => s.prefs.typography.density);
  const { input } = useDeviceEnvironment();
  // Match the pill plus its two 1px insets, including narrow windows with a mouse.
  const baseHeight = density === "compact" ? 29 : density === "comfortable" ? 37 : 33;
  const rowHeight = input.primaryPointer === "coarse" ? 46 : baseHeight;
  const previous = useRef({ items, windowed: items.length > VIRTUALIZE_THRESHOLD, rowHeight });
  const before = previous.current;
  // Avoid tearing down the window when a small folder straddles the cutoff.
  const windowed = items.length > VIRTUALIZE_THRESHOLD - (before.windowed ? 2 * OVERSCAN : 0);
  const enabled = windowed && visible;
  const getItemKey = useCallback(
    (index: number) => {
      const item = items[index];
      return item === undefined ? index : itemKey(item);
    },
    [items, itemKey],
  );
  // The virtualizer anchors count changes while enabled. Also follow the
  // first visible path across mode switches, same-size renames and resizing.
  let target = savedTop;
  const virtualCountChange = windowed && before.windowed && before.items.length !== items.length;
  if (savedTop > 0 && (before.rowHeight !== rowHeight || (before.items !== items && !virtualCountChange))) {
    const index = Math.floor(savedTop / before.rowHeight);
    const anchor = before.items[index];
    if (anchor !== undefined) {
      const path = itemKey(anchor);
      const next = getItemKey(index) === path ? index : items.findIndex((item) => itemKey(item) === path);
      if (next >= 0) target += next * rowHeight - index * before.rowHeight;
    }
  }
  const virtualizer = useVirtualizer({
    count: windowed ? items.length : 0,
    getScrollElement: () => scrollRef.current,
    // A disclosure can run before the last scroll event is delivered.
    // Read the live offset only when continuing the same unshifted list.
    initialOffset: () => {
      if (!before.windowed && target === savedTop) return scrollRef.current?.scrollTop ?? target;
      return target;
    },
    initialRect: { width: 0, height: typeof window === "undefined" ? 0 : window.innerHeight },
    getItemKey,
    anchorTo: savedTop > 0 ? "end" : "start",
    estimateSize: () => rowHeight,
    overscan: OVERSCAN,
    enabled,
  });
  // The shell still paints a closing inspector. Stop observing immediately,
  // but keep the last window in place through exit and interrupted reopens.
  const lastWindow = useRef({ height: 0, start: 0, end: 0, paddingTop: 0 });
  const rows = virtualizer.getVirtualItems();
  const first = rows[0];
  const range = enabled
    ? {
        height: virtualizer.getTotalSize(),
        start: first?.index ?? 0,
        end: (first?.index ?? 0) + rows.length,
        paddingTop: first?.start ?? 0,
      }
    : lastWindow.current;
  useLayoutEffect(() => {
    if (!visible) return;
    previous.current = { items, windowed, rowHeight };
    if (windowed) lastWindow.current = range;
    if (target !== savedTop && scrollRef.current) scrollRef.current.scrollTop = target;
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: density and pointer changes invalidate row measurements
  useLayoutEffect(() => {
    if (enabled) virtualizer.measure();
  }, [enabled, rowHeight, virtualizer]);

  const lastPath = useRef(savedTop > 0 ? revealPath : null);
  useEffect(() => {
    if (!visible || lastPath.current === revealPath) return;
    lastPath.current = revealPath;
    if (!revealPath) return;
    if (windowed) {
      const index = items.findIndex((item) => itemKey(item) === revealPath);
      if (index >= 0) virtualizer.scrollToIndex(index, { align: "auto" });
    } else {
      scrollRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
    }
  }, [items, itemKey, revealPath, scrollRef, visible, virtualizer, windowed]);

  // Keep a contiguous window in normal flow. Only the leading space changes
  // when scrolling, and crossing the threshold preserves keyed rows and focus.
  const rendered = windowed ? items.slice(range.start, range.end) : items;
  return (
    <div
      className={windowed ? "ftree-virt" : undefined}
      style={windowed ? { height: range.height, paddingTop: range.paddingTop } : undefined}
    >
      {rendered.map((item, index) => (
        <div
          key={itemKey(item)}
          data-index={windowed ? range.start + index : undefined}
          ref={enabled ? virtualizer.measureElement : undefined}
          className={windowed ? "ftree-virt-item" : undefined}
        >
          {renderItem(item)}
        </div>
      ))}
    </div>
  );
}
