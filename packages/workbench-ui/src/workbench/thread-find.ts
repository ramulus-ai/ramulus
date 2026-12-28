import { computeHighlightRanges } from "@ramulus/core";
import { type RefObject, useEffect, useRef } from "react";
import { threadScrollScale } from "./use-thread-scroll.ts";

const CSS_HIGHLIGHT_ALL = "ramulus-find";
const CSS_HIGHLIGHT_ACTIVE = "ramulus-find-active";
const MAX_HIGHLIGHT_RANGES = 1500;

interface CssHighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
}
type HighlightCtor = new (...ranges: AbstractRange[]) => unknown;
const highlightsByThread = new Map<HTMLElement, { matches: Range[]; active: Range[] }>();

export function escapeFindAttr(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

function getCssHighlightApi(): { registry: CssHighlightRegistryLike; HighlightClass: HighlightCtor } | null {
  const cssObj = (globalThis as { CSS?: { highlights?: CssHighlightRegistryLike } }).CSS;
  const HighlightClass = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  if (!cssObj?.highlights || typeof HighlightClass !== "function") return null;
  return { registry: cssObj.highlights, HighlightClass };
}

export function firstFindRange(entry: HTMLElement, needles: readonly string[]): Range | undefined {
  const walker = entry.ownerDocument.createTreeWalker(entry, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue;
    if (!text?.trim()) continue;
    const match = computeHighlightRanges(text, needles, 1)[0];
    if (!match || match[1] > text.length) continue;
    const range = entry.ownerDocument.createRange();
    range.setStart(node, match[0]);
    range.setEnd(node, match[1]);
    if (range.getBoundingClientRect?.().height > 0) return range;
  }
  return undefined;
}

export function findScrollArea(scroller: HTMLElement) {
  const viewport = scroller.getBoundingClientRect();
  let top = viewport.top;
  let bottom = viewport.bottom;
  // Read only stage siblings. Searching through a long transcript on scroll
  // would visit every rendered row before finding the bottom action.
  const stage = scroller.parentElement;
  if (stage) {
    for (const child of stage.children) {
      if (child.classList.contains("conv-findbar")) {
        top = Math.max(top, child.getBoundingClientRect().bottom);
      } else if (child.classList.contains("jump-dock")) {
        // Navigation detaches the scroll pin and can reveal this button on
        // the next frame. Reserve its mounted footprint during the transition.
        const dock = child.getBoundingClientRect();
        if (dock.height > 0 && dock.bottom > viewport.top) bottom = Math.min(bottom, dock.top);
      }
    }
  }
  // The full viewport height is needed for client-to-scroll coordinate scaling.
  return { top, bottom, height: viewport.height, center: (top + viewport.bottom) / 2 };
}

export function scrollToFindMatch(scroller: HTMLElement | null, entry: HTMLElement, needles: readonly string[]) {
  if (!scroller) return false;
  const range = firstFindRange(entry, needles);
  if (!range) return false;
  const match = range.getBoundingClientRect();
  const area = findScrollArea(scroller);
  if (area.top >= area.bottom) return false;
  // Keep the usual anchor unless it would put the match against the dock.
  const center = area.center + match.height <= area.bottom ? area.center : (area.top + area.bottom) / 2;
  const delta = (match.top + match.bottom) / 2 - center;
  // An opening disclosure translates its body to rest. Aim at that final
  // position once, without chasing the animation or overriding later input.
  const body = range.startContainer.parentElement?.closest(".rm-disc-body");
  const transform = body && getComputedStyle(body).transform;
  const shift =
    transform && transform !== "none" && typeof DOMMatrixReadOnly !== "undefined"
      ? new DOMMatrixReadOnly(transform).m42
      : 0;
  scroller.scrollTo({
    top: scroller.scrollTop + delta / threadScrollScale(scroller, area.height) - shift,
    behavior: "auto",
  });
  return true;
}

function syncCssFindHighlights(): void {
  const api = getCssHighlightApi();
  if (!api) return;
  for (const scroller of [...highlightsByThread.keys()]) {
    if (!scroller.isConnected) highlightsByThread.delete(scroller);
  }
  const threads = [...highlightsByThread.values()];
  const matches = threads.flatMap((thread) => thread.matches);
  const active = threads.flatMap((thread) => thread.active);
  if (matches.length > 0) api.registry.set(CSS_HIGHLIGHT_ALL, new api.HighlightClass(...matches));
  else api.registry.delete(CSS_HIGHLIGHT_ALL);
  if (active.length > 0) api.registry.set(CSS_HIGHLIGHT_ACTIVE, new api.HighlightClass(...active));
  else api.registry.delete(CSS_HIGHLIGHT_ACTIVE);
}

function applyCssFindHighlights(scroller: HTMLElement, needles: readonly string[], activeEntryId: string | null): void {
  const allRanges: Range[] = [];
  const activeRanges: Range[] = [];
  const activeAttr = activeEntryId ? `[data-find-entry="${escapeFindAttr(activeEntryId)}"]` : null;
  const viewport = scroller.getBoundingClientRect();
  const walker = scroller.ownerDocument.createTreeWalker(scroller, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      const element = node as HTMLElement;
      if (viewport.height && element.hasAttribute("data-find-entry")) {
        const rect = element.getBoundingClientRect();
        if (rect.height && (rect.bottom < viewport.top || rect.top > viewport.bottom)) return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_SKIP;
    },
  });
  let total = 0;
  while (total < MAX_HIGHLIGHT_RANGES) {
    const node = walker.nextNode();
    if (!node) break;
    const text = node.nodeValue;
    if (!text?.trim()) continue;
    const parent = node.parentElement;
    if (!parent) continue;
    const owner = parent.closest<HTMLElement>("[data-find-entry]");
    if (!owner || !scroller.contains(owner)) continue;
    const ranges = computeHighlightRanges(text, needles, 32);
    if (ranges.length === 0) continue;
    const isActive = Boolean(
      activeEntryId && (owner.dataset.findEntry === activeEntryId || (activeAttr && owner.closest(activeAttr))),
    );
    for (const [start, end] of ranges) {
      if (total >= MAX_HIGHLIGHT_RANGES) break;
      try {
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        if (isActive) activeRanges.push(range);
        else allRanges.push(range);
        total += 1;
      } catch {
        // Ignore detached text nodes mid-reconcile.
      }
    }
  }
  highlightsByThread.set(scroller, { matches: allRanges, active: activeRanges });
  syncCssFindHighlights();
}

export function useThreadHighlights(
  scrollRef: RefObject<HTMLElement | null>,
  highlightNeedles: readonly string[],
  activeFindEntryId: string | null,
  hidden: boolean,
) {
  const current = useRef({ highlightNeedles, activeFindEntryId });
  const schedule = useRef<(() => void) | null>(null);
  const enabled = !hidden && highlightNeedles.length > 0;
  useEffect(() => {
    current.current = { highlightNeedles, activeFindEntryId };
    schedule.current?.();
  }, [highlightNeedles, activeFindEntryId]);
  // Selection, query and DOM changes share one publication per animation frame.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!enabled || !scroller || !getCssHighlightApi()) return;

    let rafId: number | null = null;
    const syncHighlights = () =>
      applyCssFindHighlights(scroller, current.current.highlightNeedles, current.current.activeFindEntryId);
    const scheduleSync = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          syncHighlights();
        });
      } else {
        syncHighlights();
      }
    };

    scroller.setAttribute("data-thread-find", "");
    schedule.current = scheduleSync;
    scheduleSync();
    scroller.addEventListener("scroll", scheduleSync, { passive: true });
    const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    resize?.observe(scroller);
    const observer = new MutationObserver(scheduleSync);
    observer.observe(scroller, { childList: true, characterData: true, subtree: true });
    return () => {
      observer.disconnect();
      resize?.disconnect();
      scroller.removeEventListener("scroll", scheduleSync);
      schedule.current = null;
      scroller.removeAttribute("data-thread-find");
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      if (highlightsByThread.delete(scroller)) syncCssFindHighlights();
    };
  }, [enabled, scrollRef]);
}
