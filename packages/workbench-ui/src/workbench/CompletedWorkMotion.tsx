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
  pinnedTop: number;
}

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
    // The new header has already landed above the reply. Keep the old
    // rows at their original screen coordinates as they dissolve.
    ink.style.top = `-${offset}px`;
  } else {
    const head = ink.querySelector<HTMLElement>(
      ":scope > .turn-group:first-child > .work-head, :scope > .thread-vrow:first-child > .turn-group > .work-head",
    );
    if (head) head.style.visibility = "hidden";
    else exit.dataset.replacesText = "";
  }
  exit.append(ink);
}

// Both virtual rows and ordinary messages are in normal flow. Measure the
// retiring run just before React removes it, never on streaming text deltas.
export class CompletedWorkMotion extends Component<Props> {
  private stop: (() => void) | undefined;

  override getSnapshotBeforeUpdate(prev: Props): Fold | null {
    const { entries, freshIds, agentId, hidden, scroller } = this.props;
    const viewport = scroller.current;
    if (!viewport || hidden || prev.hidden || agentId !== prev.agentId || freshIds === prev.freshIds) return null;
    for (const id of freshIds) {
      if (!id.startsWith("work:") || prev.freshIds.has(id)) continue;
      if (!canAnimateStage() || viewport.closest("[inert]")) return null;
      const reply = entries.findLast((e) => e.k === "prose" && e.completedWork?.group.id === id);
      if (reply?.k !== "prose" || !reply.completedWork) continue;
      const { group, count } = reply.completedWork;
      const first = group.steps[0];
      if (!first || group.computerLive) continue;

      const from = viewport.querySelector<HTMLElement>(
        `[data-find-entry="${escapeFindAttr(first.id)}"],[data-find-entry="proc:${escapeFindAttr(first.id)}"]`,
      );
      const end =
        viewport.querySelector<HTMLElement>(`[data-msg-entry-id="${escapeFindAttr(reply.id)}"]`) ??
        viewport.querySelector<HTMLElement>(".live");
      if (!end) continue;
      const finish = end.closest<HTMLElement>(".thread-vrow") ?? end;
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
      while (row instanceof HTMLElement && row !== finish && rows.length < count) {
        rows.push(row);
        row = row.nextElementSibling;
      }
      if (row !== finish) continue;
      return {
        id,
        rows,
        height: (bottom - top) / threadScrollScale(viewport, bounds.height),
        pinnedTop: viewport.dataset.pin === "latest" ? viewport.scrollTop : 0,
      };
    }
    return null;
  }

  override componentDidUpdate(prev: Props, _state: unknown, fold?: Fold | null) {
    const { scroller, agentId, hidden } = this.props;
    if (hidden || agentId !== prev.agentId || fold) this.stop?.();
    const viewport = scroller.current;
    if (!fold || !viewport) return;
    const group = viewport.querySelector<HTMLElement>(`.turn-group[data-find-entry="${escapeFindAttr(fold.id)}"]`);
    if (!group) return;
    const exit = document.createElement("div");
    exit.className = "work-exit proc-closing proc-auto-closing";
    exit.inert = true;
    exit.setAttribute("aria-hidden", "true");
    const style = getComputedStyle(group);
    const header = group.offsetHeight + Number.parseFloat(style.marginBottom);
    const distance = fold.height - header;
    if (!(distance > 1)) return;
    // The scroll range absorbs this part of the fold. Settle it before
    // paint so neither the summary nor earlier turns travel down the page.
    // Only the distance the answer actually needs to move affects layout.
    const offset = Math.min(distance, Math.max(0, fold.pinnedTop));
    const travel = Math.min(distance - offset, viewport.clientHeight);
    const pivot = group.closest<HTMLElement>(".thread-vrow") ?? group;
    const list = pivot.parentElement;
    if (offset && list) {
      list.dataset.workFold = "";
      pivot.dataset.workReveal = "";
      list.style.setProperty("--work-previous-y", `-${offset}px`);
      exit.style.setProperty("--work-cover", `${offset + header}px`);
    }
    appendRetiringRows(exit, fold.rows, offset);
    group.append(exit);
    const easing = style.getPropertyValue("--ease-theme").trim() || "ease-in-out";
    const sheet = motionTime(style, "--motion-sheet", 300);
    const fraction = travel / Math.max(1, viewport.clientHeight);
    const duration = sheet + (motionTime(style, "--motion-theme", 680) - sheet) * fraction;
    const frames: Keyframe[] = [
      { height: `${travel}px`, opacity: 1 },
      { height: "0px", opacity: 0 },
    ];
    const animation = exit.animate(frames, {
      // A slow layout can sample before the animation start time. Keep the
      // measured height until it starts and zero until the node is removed.
      fill: "both",
      duration,
      easing,
    });
    // The new footer and virtual spacers finish layout later in this commit.
    // Undo only the browser's intermediate scroll clamp before the first paint.
    const target = fold.pinnedTop - offset;
    if (target > 0) {
      queueMicrotask(() => {
        if (!exit.isConnected || viewport.dataset.pin !== "latest" || viewport.scrollTop >= target) return;
        markThreadScrollWrite(viewport);
        viewport.scrollTop = target;
      });
    }
    const clear = () => {
      animation.oncancel = null;
      observer.disconnect();
      animation.cancel();
      exit.remove();
      if (offset && list) {
        delete list.dataset.workFold;
        delete pivot.dataset.workReveal;
        list.style.removeProperty("--work-previous-y");
      }
      if (this.stop === clear) this.stop = undefined;
    };
    this.stop = clear;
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
  }

  override componentWillUnmount() {
    this.stop?.();
  }

  override render() {
    return null;
  }
}
