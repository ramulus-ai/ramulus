import { type RefObject, useLayoutEffect, useRef } from "react";
import { canAnimateStage } from "../shell/stage-motion.ts";
import { motionTime } from "../ui/gesture-motion.ts";

type TreeItem = { key: string; depth: number; expanded?: boolean; loading?: boolean };

// Only animate a single disclosure, including its first asynchronous result.
// Filtering, scrolling, background inserts and "collapse all" have no such pivot.
function disclosureIndex(before: readonly TreeItem[], after: readonly TreeItem[]) {
  const opening = after.length > before.length;
  const short = opening ? before : after;
  const long = opening ? after : before;
  const count = long.length - short.length;
  for (let i = 0; i < short.length; i++) {
    const folder = long[i];
    const other = short[i];
    if (!folder || !other || folder.key !== other.key) return -1;
    if (!folder.expanded || folder.loading || (other.expanded && !other.loading)) continue;
    const last = long[i + count];
    if (!last || last.depth <= folder.depth || long[i + count + 1]?.key !== short[i + 1]?.key) return -1;
    return i;
  }
  return -1;
}

export function captureClosingFolder(row: HTMLElement, scroll: HTMLElement | null) {
  // Retain only the mounted descendants until the next layout commit.
  const rows: Element[] = [];
  let next = row.parentElement?.nextElementSibling;
  const level = Number(row.getAttribute("aria-level"));
  while (next && Number(next.firstElementChild?.getAttribute("aria-level")) > level) {
    rows.push(next);
    next = next.nextElementSibling;
  }
  return { top: scroll?.scrollTop ?? 0, rows };
}

export function useFileTreeMotion(
  tree: RefObject<HTMLElement | null>,
  scroll: RefObject<HTMLElement | null>,
  items: readonly TreeItem[],
  scope: string | null,
  closing: RefObject<{ top: number; rows: Element[] } | null>,
) {
  const previous = useRef({ items, scope });
  const active = useRef(new Map<HTMLElement, Animation>());
  const exit = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    const foldStart = closing.current;
    closing.current = null;
    const before = previous.current;
    previous.current = { items, scope };
    const animations = active.current;
    const list = tree.current?.firstElementChild;
    const viewport = scroll.current;
    if (!scope || before.scope !== scope || !(list instanceof HTMLElement) || !viewport) return;
    const delta = items.length - before.items.length;
    if (!delta || !canAnimateStage()) return;
    const pivot = disclosureIndex(before.items, items);
    if (pivot < 0) return;
    exit.current?.cancel();

    // Read the common row height once. Work only on mounted rows, in list
    // coordinates so neither scrolling nor the dock's own transform is replayed.
    const start = Number(list.firstElementChild?.getAttribute("data-index") ?? 0);
    const folder = list.children[pivot - start];
    if (!(folder instanceof HTMLElement)) return;
    const height = folder.offsetHeight;
    const top = viewport.scrollTop;
    const bottom = top + viewport.clientHeight;
    if (!height || (pivot + 1) * height <= top || pivot * height >= bottom) return;
    const style = getComputedStyle(list);
    const timing = {
      duration: motionTime(style, "--motion-surface", 180),
      easing: style.getPropertyValue("--ease-standard").trim() || "ease-out",
    };
    const distance = delta * height;
    // Only slide if the rendered buffer can cover the entire movement.
    const end = start + list.children.length;
    const glide =
      Math.abs(distance) <= viewport.clientHeight / 2 &&
      (delta < 0 || end === items.length || end * height >= bottom + distance);
    let clipped = 0;
    const moves: [HTMLElement, Keyframe[]][] = [];
    // Near the bottom, the browser can clamp scrollTop as soon as the list
    // shrinks. Ease the entire window from its old position without adding space.
    if (foldStart && top < foldStart.top) {
      moves.push([list, [{ translate: `0 ${top - foldStart.top}px` }, { translate: "0 0" }]]);
    }
    for (let i = pivot + 1; i < end; i++) {
      const node = list.children[i - start];
      if (!(node instanceof HTMLElement)) continue;
      const entering = i <= pivot + delta;
      const y = i * height;
      if (y >= bottom && (entering || !glide || y - distance >= bottom)) break;
      if (entering || !glide) {
        // Reveal children as the rows below make room. Large branches settle
        // locally instead of sweeping an entire screen of filenames past.
        const offset = entering && glide ? (i - pivot - 0.5) / delta : 0;
        const opacity = glide ? 0 : 0.5;
        moves.push([node, [{ opacity }, { opacity, offset }, { opacity: 1 }]]);
      } else {
        // A second click can reverse the fold midway through the first one.
        const running = animations.get(node);
        const remaining = running ? Number.parseFloat(getComputedStyle(node).translate.split(" ")[1] ?? "0") : 0;
        if (i === pivot + 1 && delta < 0) clipped = Math.min(1, Math.max(0, remaining / distance));
        moves.push([node, [{ translate: `0 ${remaining - distance}px` }, { translate: "0 0" }]]);
      }
    }
    // Reuse the detached rows as a passive exit layer. They no longer
    // contribute to the scroll range, virtualizer, hit testing or focus.
    const removed = foldStart?.rows;
    if (glide && removed?.length === -delta && removed.every((row) => !row.isConnected)) {
      const layer = document.createElement("div");
      layer.className = "ftree-fold";
      layer.inert = true;
      layer.setAttribute("aria-hidden", "true");
      layer.append(...removed);
      folder.firstElementChild?.append(layer);
      const fold = layer.animate(
        [
          { clipPath: `inset(0 0 ${clipped * 100}% 0)`, opacity: 1 - clipped },
          { clipPath: "inset(0 0 100% 0)", opacity: 0 },
        ],
        // Stay hidden between the last sample and the finish callback.
        { ...timing, fill: "forwards" },
      );
      exit.current = fold;
      const clear = () => {
        layer.remove();
        if (exit.current === fold) exit.current = null;
      };
      fold.finished.then(clear, clear);
    }
    for (const [node, frames] of moves) {
      animations.get(node)?.cancel();
      const animation = node.animate(frames, timing);
      animations.set(node, animation);
      const clear = () => {
        if (animations.get(node) === animation) animations.delete(node);
      };
      animation.finished.then(clear, clear);
    }
  }, [items, scope, scroll, tree, closing]);

  useLayoutEffect(() => {
    if (!scope) return;
    const animations = active.current;
    return () => {
      exit.current?.cancel();
      for (const animation of animations.values()) animation.cancel();
      animations.clear();
    };
  }, [scope]);
}
