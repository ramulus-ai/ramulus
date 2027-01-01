import { motionTime } from "../ui/gesture-motion.ts";

export const MAX_SEND_TRAVEL_X = 64;

// Only compress the unused space between bubbles.
function availableGap(previous: HTMLElement, incoming: HTMLElement): number {
  const style = getComputedStyle(incoming);
  return Math.max(
    0,
    (Number.parseFloat(getComputedStyle(previous).paddingBottom) || 0) +
      (Number.parseFloat(style.paddingTop) || 0) +
      (Number.parseFloat(style.marginTop) || 0) -
      6,
  );
}

// A short follow-up and the typing indicator can travel side by side.
// Measure once on insertion, allowing for the send animation and pending indicator.
// A full-width message, or attachment keeps its own line.
function followUpGap(entry: HTMLElement, status: HTMLElement): number {
  const room = availableGap(entry, status);
  const row = entry.querySelector<HTMLElement>(":scope > .companion-msg-row:only-child");
  const bubble = row?.querySelector<HTMLElement>(".companion-msg-user-bubble");
  const dots = status.querySelector<HTMLElement>(".companion-typing-bubble");
  if (!row || !bubble || !dots) return room;
  const tools = row.querySelector<HTMLElement>(".companion-msg-sending");
  const spare = (row.clientWidth || entry.clientWidth) - bubble.offsetWidth - dots.offsetWidth;
  if (spare < Math.max(MAX_SEND_TRAVEL_X, tools?.offsetWidth ?? 0) + 12) return room;
  return room + Math.min(bubble.offsetHeight, dots.offsetHeight);
}

// Keep native scrolling authoritative. Only visual offsets move, so the
// newest line is readable even on the first frame.
export function createTailMotion() {
  const rate = 0.039;
  let target: HTMLElement | null = null;
  let frame: number | null = null;
  let time = 0;
  let offset = 0;
  let velocity = 0;
  let history: HTMLElement[] = [];
  let gap = 0;
  let status: HTMLElement | null = null;
  let statusSpace = 0;
  let pending: HTMLElement | null = null;
  let trailingGap = 0;

  let card: { element: HTMLElement; ratio: number } | null = null;
  let transition: { start: number; duration: number; from: number } | null = null;

  function clearGap() {
    transition = null;
    if (card) {
      card.element.style.scale = "";
      card.element.style.transformOrigin = "";
      card = null;
    }
    for (const row of history) row.style.translate = "";
    if (pending) pending.style.translate = "";
    pending = null;
    history = [];
    gap = trailingGap = 0;
  }

  function cancel() {
    if (frame !== null) cancelAnimationFrame(frame);
    if (target) target.style.translate = "";
    if (status) status.style.translate = "";
    status = null;
    clearGap();
    target = null;
    frame = null;
    offset = velocity = 0;
  }

  function advance(now: number) {
    let next: number;
    if (transition) {
      // Spread a large change across the existing surface transition. The
      // line spring would spend most of this distance in its first two frames.
      const p = Math.min(1, (now - transition.start) / transition.duration);
      next = transition.from * (1 - p * p * (3 - 2 * p));
      velocity = 0;
    } else {
      // Exact critically damped response, independent of refresh rate.
      const dt = Math.max(0, now - time);
      const decay = Math.exp(-rate * dt);
      const impulse = (velocity + rate * offset) * dt;
      next = (offset + impulse) * decay;
      velocity = (velocity - rate * impulse) * decay;
    }
    if (gap) {
      gap *= next / offset;
      trailingGap *= next / offset;
    }
    offset = next;
    time = now;
  }

  function render() {
    if (!target || (Math.abs(offset) < 0.1 && gap < 0.1)) {
      cancel();
      return;
    }
    target.style.translate = `0 ${offset}px`;
    // Keep the dots still as streamed lines grow into their reserved space.
    if (status) status.style.translate = `0 ${-Math.min(statusSpace, offset)}px`;
    if (pending) pending.style.translate = `0 ${trailingGap}px`;
    if (card) card.element.style.scale = String(1 - gap * card.ratio);
    const shift = `0 ${gap}px`;
    for (const row of history) row.style.translate = shift;
    frame ??= requestAnimationFrame((timestamp) => {
      frame = null;
      advance(Math.max(time, timestamp));
      render();
    });
  }

  return {
    cancel,
    get offset() {
      return offset;
    },
    offsetFor(list: HTMLElement) {
      return history.includes(list) ? offset + gap : offset;
    },
    move(
      inner: HTMLElement,
      distance: number,
      inserted?: HTMLElement | null,
      list?: HTMLElement | null,
      resized = false,
    ) {
      if (inner !== target) cancel();
      const now = performance.now();
      // Retarget from the last painted sample, even after a busy commit.
      target = inner;
      time = now;
      const dots = inner.querySelector<HTMLElement>(".companion-reply-status");
      if (dots !== status) {
        status = dots;
        statusSpace = dots ? Number.parseFloat(getComputedStyle(dots).top) || 0 : 0;
      }
      // A send can interrupt the previous gap. Reuse the current visual
      // position, bounded by the bottom inset or one disappearing status.
      const remaining = offset + gap + distance;
      if (!inserted && resized && Math.abs(remaining) > 52 && list?.lastElementChild instanceof HTMLElement) {
        inserted = list.lastElementChild;
      }
      const reply =
        Math.abs(remaining) > 52 && inserted?.querySelector<HTMLElement>(":scope > .companion-msg.is-companion");
      const rich =
        reply && reply.querySelector(".companion-artifacts-grid, [data-has-genui], .companion-inline-card")
          ? reply
          : null;
      // A shrinking panel has already freed space below the last line.
      const minOffset = rich && resized ? -Math.max(52, (inner.parentElement?.clientHeight ?? 0) / 2) : -52;
      const next = Math.max(minOffset, Math.min(remaining, 36));
      const excess = remaining - next;
      clearGap();
      if (rich || (status && inserted?.classList.contains("companion-outbox-entry") && remaining > 52)) {
        const duration = motionTime(getComputedStyle(inner), "--motion-surface", 180);
        if (duration > 0) transition = { from: next, start: now, duration };
      }
      if (inserted && excess > 1) {
        const rows = Array.from(
          inner.querySelectorAll<HTMLElement>(".companion-vrow, .companion-outbox-entry, .companion-reply-status"),
        );
        const index = rows.indexOf(inserted);
        const previous = rows[index - 1];
        if (previous) {
          gap = Math.min(availableGap(previous, inserted), excess);
          // A follow-up can also use the space between its bubble and the dots.
          if (
            status &&
            rows[index + 1] === status &&
            inserted.classList.contains("companion-outbox-entry") &&
            excess > gap
          ) {
            trailingGap = Math.min(followUpGap(inserted, status), excess - gap);
            gap += trailingGap;
            if (trailingGap) pending = inserted;
          }
          if (rich && transition && excess > gap) {
            // Keep the native height and the entire preview. Grow only the
            // reply, leaving both its outside padding and the dots alone.
            const height = rich.offsetHeight;
            if (height) {
              const travel = Math.min(excess - gap, height * 0.75);
              gap += travel;
              card = { element: rich, ratio: travel / height / gap };
              rich.style.transformOrigin = "left bottom";
            }
          }
          if (gap) {
            history = rows.slice(0, index);
            // Move the entire virtual list once for an outbox or status.
            if (list && !list.contains(inserted)) history = [list, ...history.filter((row) => !list.contains(row))];
          }
        }
      }
      // Keep velocity only while it points toward the new destination and
      // cannot carry the spring past it when the direction changes.
      const direction = -Math.sign(next);
      velocity = direction * Math.min(Math.abs(next) * rate, Math.max(0, direction * velocity));
      offset = next;
      render();
    },
  };
}
