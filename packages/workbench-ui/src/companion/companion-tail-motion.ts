export const MAX_SEND_TRAVEL_X = 64;

// Only compress the unused space between bubbles. Narrow panes reserve a
// footer for hover controls that must remain reachable while visible.
function availableGap(previous: HTMLElement, incoming: HTMLElement): number {
  const style = getComputedStyle(incoming);
  let room =
    (Number.parseFloat(getComputedStyle(previous).paddingBottom) || 0) +
    (Number.parseFloat(style.paddingTop) || 0) +
    (Number.parseFloat(style.marginTop) || 0) -
    6;
  const footer = previous.querySelector<HTMLElement>(".companion-msg-side-tools, .companion-msg-side-meta");
  if (
    footer?.parentElement &&
    footer.offsetHeight &&
    !previous.matches(":hover, :focus-within") &&
    getComputedStyle(footer.parentElement).display === "contents" &&
    getComputedStyle(footer).opacity === "0"
  )
    room += footer.offsetHeight;
  return Math.max(0, room);
}

// A short follow-up and the typing indicator can travel side by side.
// Measure once on insertion, allowing for the send animation and timestamp.
// A full-width message, attachment or footer keeps its own line.
function followUpGap(entry: HTMLElement, status: HTMLElement): number {
  const room = availableGap(entry, status);
  const row = entry.querySelector<HTMLElement>(":scope > .companion-msg-row:only-child");
  const bubble = row?.querySelector<HTMLElement>(".companion-msg-user-bubble");
  const dots = status.querySelector<HTMLElement>(".companion-typing-bubble");
  if (!row || !bubble || !dots) return room;
  const tools = row.querySelector<HTMLElement>(".companion-msg-side-tools");
  const spare = row.clientWidth - bubble.offsetWidth - dots.offsetWidth;
  if (spare < Math.max(MAX_SEND_TRAVEL_X, tools?.offsetWidth ?? 0) + 12) return room;
  return room + Math.min(bubble.offsetHeight, dots.offsetHeight) / 2;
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

  function clearGap() {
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
    // Exact critically damped response, independent of refresh rate.
    const dt = Math.max(0, now - time);
    const decay = Math.exp(-rate * dt);
    const impulse = (velocity + rate * offset) * dt;
    const next = (offset + impulse) * decay;
    if (gap) {
      gap *= next / offset;
      trailingGap *= next / offset;
    }
    offset = next;
    velocity = (velocity - rate * impulse) * decay;
    time = now;
  }

  function render() {
    if (!target || Math.abs(offset) < 0.1) {
      cancel();
      return;
    }
    target.style.translate = `0 ${offset}px`;
    // Keep the dots still as streamed lines grow into their reserved space.
    if (status) status.style.translate = `0 ${-Math.min(statusSpace, offset)}px`;
    if (pending) pending.style.translate = `0 ${trailingGap}px`;
    for (const row of history) row.style.translate = `0 ${gap}px`;
    frame ??= requestAnimationFrame(() => {
      frame = null;
      advance(performance.now());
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
    move(inner: HTMLElement, distance: number, inserted?: HTMLElement | null, list?: HTMLElement | null) {
      if (inner !== target) cancel();
      const now = performance.now();
      if (target) advance(now);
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
      const next = Math.max(-52, Math.min(remaining, 36));
      const excess = remaining - next;
      clearGap();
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
