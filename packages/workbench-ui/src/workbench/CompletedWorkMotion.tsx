import { Component, type RefObject } from "react";
import { markThreadScrollWrite } from "../shell/dock-thread.ts";
import { canAnimateStage } from "../shell/stage-motion.ts";
import { motionTime } from "../ui/gesture-motion.ts";
import type { Entry } from "./model/entries.ts";
import { escapeFindAttr } from "./thread-find.ts";
import { threadScrollScale } from "./use-thread-scroll.ts";

interface Props {
  entries: readonly Entry[];
  freshIds: ReadonlySet<string>;
  scroller: RefObject<HTMLDivElement | null>;
  agentId: string;
  hidden: boolean;
}

interface Fold {
  id: string;
  height: number;
  rows: HTMLElement[];
}

interface FoldSnapshot {
  folds: Fold[];
  pinnedTop: number;
}

// Share the handoff on the eased timeline so old steps never show through the summary.
const SUMMARY_REVEAL = 0.8;

function appendRetiringRows(exit: HTMLElement, rows: HTMLElement[], offset: number) {
  // Keep the outgoing ink at its original scale. Never restart media or
  // mount a second interactive copy of a tool, message or embedded view.
  if (rows.some((row) => row.isConnected || row.querySelector("iframe,img,video,audio,object,embed"))) return;
  const ink = document.createElement("div");
  ink.className = "work-exit-rows";
  ink.append(...rows);
  // A fading row must never become a search result or scroll bookmark.
  for (const el of ink.querySelectorAll("[data-find-entry], [data-msg-entry-id]")) {
    el.removeAttribute("data-find-entry");
    el.removeAttribute("data-msg-entry-id");
  }
  if (offset) {
    ink.dataset.pinned = "";
    ink.style.top = `-${offset}px`;
  } else {
    const head = ink.querySelector<HTMLElement>(
      ":scope > .turn-group:first-child > .work-head, :scope > .thread-vrow:first-child > .turn-group > .work-head",
    );
    if (head) head.style.visibility = "hidden";
    else exit.dataset.replacesText = "";
  }
  exit.append(ink);
  return ink;
}

function slideHistory(group: HTMLElement, viewport: HTMLElement, shift: number, timing: KeyframeAnimationOptions) {
  // Only siblings within a screen of the settled summary can slide into view.
  // Read their positions together before starting any of the translations.
  const pivot = group.closest(".thread-vrow") ?? group;
  const limit = pivot.getBoundingClientRect().top - viewport.getBoundingClientRect().height;
  const rows: Element[] = [];
  for (let row = pivot.previousElementSibling; row; row = row.previousElementSibling) {
    if (row.getBoundingClientRect().bottom < limit) break;
    rows.push(row);
  }
  // A notice can separate two simultaneous folds. Earlier rows travel the
  // sum of their offsets, while the notice only follows the fold below it.
  const frames = [{ translate: `0 -${shift}px` }, { translate: "0 0" }];
  return rows.map((row) => row.animate(frames, { ...timing, composite: "add" }));
}

// Both virtual rows and ordinary messages are in normal flow. Measure the
// retiring run just before React removes it, never on streaming text deltas.
export class CompletedWorkMotion extends Component<Props> {
  private readonly stops = new Set<() => void>();

  override getSnapshotBeforeUpdate(prev: Props): FoldSnapshot | null {
    const { entries, freshIds, agentId, hidden, scroller } = this.props;
    const viewport = scroller.current;
    if (!viewport || hidden || prev.hidden || agentId !== prev.agentId || freshIds === prev.freshIds) return null;
    if (![...freshIds].some((id) => id.startsWith("work:") && !prev.freshIds.has(id))) return null;
    if (!canAnimateStage() || viewport.closest("[inert]")) return null;
    const folds: Fold[] = [];
    for (const [index, group] of entries.entries()) {
      if (group.k !== "process" || !group.sourceRows || !freshIds.has(group.id) || prev.freshIds.has(group.id))
        continue;
      const next = entries[index + 1];
      const first = group.steps[0];
      if (!next || !first || group.computerLive) continue;

      const from = viewport.querySelector<HTMLElement>(
        `[data-find-entry="${escapeFindAttr(first.id)}"],[data-find-entry="proc:${escapeFindAttr(first.id)}"]`,
      );
      // Measure to this run's own boundary, never through a card to a later answer.
      const key = escapeFindAttr(next.id);
      const end =
        viewport.querySelector<HTMLElement>(`[data-find-entry="${key}"],[data-msg-entry-id="${key}"]`) ??
        (next.k === "prose" ? viewport.querySelector<HTMLElement>(".live") : null);
      if (!end) continue;
      const finish = end.closest<HTMLElement>(".thread-vrow, .col > *") ?? end;
      let start = from?.closest<HTMLElement>(".thread-vrow, .col > *");
      // A long run can begin outside the mounted virtual window. Only
      // borrow its visible suffix if the first mounted row belongs to it.
      if (!start && finish.classList.contains("thread-vrow")) {
        const row = finish.parentElement?.firstElementChild;
        const key = row?.querySelector<HTMLElement>("[data-find-entry]")?.dataset.findEntry;
        if (
          row instanceof HTMLElement &&
          key &&
          group.steps.some((step) => key === step.id || key === `proc:${step.id}`)
        ) {
          start = row;
        }
      }
      if (!start || start.parentElement !== finish.parentElement) continue;
      const bounds = viewport.getBoundingClientRect();
      const top = start.getBoundingClientRect().top;
      const bottom = finish.getBoundingClientRect().top;
      if (top >= bounds.bottom || bottom <= bounds.top || bottom <= top) continue;
      const rows: HTMLElement[] = [];
      let row: Element | null = start;
      while (row instanceof HTMLElement && row !== finish && rows.length < group.sourceRows.length) {
        rows.push(row);
        row = row.nextElementSibling;
      }
      if (row !== finish) continue;
      folds.push({
        id: group.id,
        rows,
        height: (bottom - top) / threadScrollScale(viewport, bounds.height),
      });
    }
    return folds.length ? { folds, pinnedTop: viewport.dataset.pin === "latest" ? viewport.scrollTop : 0 } : null;
  }

  override componentDidUpdate(prev: Props, _state: unknown, snapshot?: FoldSnapshot | null) {
    const { scroller, agentId, hidden } = this.props;
    if (hidden || agentId !== prev.agentId || snapshot) this.stop();
    const viewport = scroller.current;
    if (!snapshot || !viewport) return;
    // All visible runs share one scroll range. Spend it once, in document order.
    let target = Math.max(0, snapshot.pinnedTop);
    for (const fold of snapshot.folds) target -= this.animateFold(viewport, fold, target);
    if (target > 0 && this.stops.size) {
      // Undo the browser's intermediate clamp after virtual spacers finish layout.
      queueMicrotask(() => {
        if (!this.stops.size || viewport.dataset.pin !== "latest" || viewport.scrollTop >= target) return;
        markThreadScrollWrite(viewport);
        viewport.scrollTop = target;
      });
    }
  }

  private animateFold(viewport: HTMLElement, fold: Fold, remaining: number) {
    const group = viewport.querySelector<HTMLElement>(`.turn-group[data-find-entry="${escapeFindAttr(fold.id)}"]`);
    if (!group) return 0;
    const exit = document.createElement("div");
    exit.className = "work-exit proc-closing proc-auto-closing";
    exit.inert = true;
    exit.setAttribute("aria-hidden", "true");
    const style = getComputedStyle(group);
    const header = group.offsetHeight + Number.parseFloat(style.marginBottom);
    const distance = fold.height - header;
    if (!(distance > 1)) return 0;
    // Settle the scroll range before paint. Animate only the space
    // below the header that the reply actually needs to travel.
    const offset = Math.min(distance, remaining);
    const travel = Math.min(distance - offset, viewport.clientHeight);
    const shift = Math.min(offset, viewport.clientHeight);
    const easing = style.getPropertyValue("--ease-theme").trim() || "ease-in-out";
    const sheet = motionTime(style, "--motion-sheet", 300);
    const fraction = Math.min(distance / Math.max(1, viewport.clientHeight), 1);
    const duration = sheet + (motionTime(style, "--motion-theme", 680) - sheet) * fraction;
    const timing = { fill: "both", duration, easing } as const;
    const slides = shift ? slideHistory(group, viewport, shift, timing) : [];
    const ink = appendRetiringRows(exit, fold.rows, offset);
    group.append(exit);
    const frames: Keyframe[] = [{ height: `${travel}px`, opacity: 1 }];
    if (shift && ink) {
      frames.push({ opacity: 0, offset: SUMMARY_REVEAL });
      // Keep the old text at its original scale and slide the soft clip edge
      // down with the history. A virtual run can be taller than the viewport.
      ink.style.setProperty("--work-cover", `${offset + header}px`);
      slides.push(ink.animate([{ maskPosition: `0 -${shift + header}px` }, { maskPosition: "0 0" }], timing));
      const head = group.querySelector(":scope > .work-head");
      if (head) {
        const hidden = { opacity: 0, translate: "0 -0.5lh" };
        slides.push(
          head.animate([hidden, { ...hidden, offset: SUMMARY_REVEAL }, { opacity: 1, translate: "0 0" }], timing),
        );
      }
    }
    frames.push({ height: "0px", opacity: 0 });
    const animation = exit.animate(frames, timing);
    const clear = () => {
      animation.oncancel = null;
      observer.disconnect();
      animation.cancel();
      exit.remove();
      for (const slide of slides) slide.cancel();
      this.stops.delete(clear);
    };
    this.stops.add(clear);
    // An immediate reopen (click, keyboard or find) replaces the outgoing
    // track. Start the normal disclosure transition at the same visible
    // height before paint, so further reversals stay on the CSS transition.
    const observer = new MutationObserver(() => {
      const body = group.querySelector<HTMLElement>(':scope > .act-collapse[data-open="true"]');
      if (!body) return;
      const height = exit.offsetHeight;
      const full = body.firstElementChild?.scrollHeight;
      if (height && full) {
        body.style.transition = "none";
        body.style.gridTemplateRows = `${Math.min(1, height / full)}fr`;
        clear();
        void body.offsetHeight;
        body.style.removeProperty("transition");
        body.style.removeProperty("grid-template-rows");
      } else clear();
    });
    observer.observe(group, { attributes: true, attributeFilter: ["data-open"] });
    animation.onfinish = clear;
    animation.oncancel = clear;
    return offset;
  }

  private stop() {
    for (const clear of this.stops) clear();
  }

  override componentWillUnmount() {
    this.stop();
  }

  override render() {
    return null;
  }
}
