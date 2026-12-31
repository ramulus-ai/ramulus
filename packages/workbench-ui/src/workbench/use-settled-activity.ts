// A streamed sentence, a tool call and a short idle gap can all occur within a second.
// Keep the current label and icon through brief gaps, but show requests for input immediately.
import { useEffect, useRef, useState } from "react";
import type { Activity } from "./model/entries.ts";
import { useStreamHidden } from "./use-now.ts";

/** Delay for step previews, reconnect feedback and subagent summaries. */
export const LIVE_MIN_DWELL_MS = 700;
/** Allow a short call to finish without starting a new animation in the thread. */
export const LIVE_PHASE_CONFIRM_MS = 400;
/** Give a visible action time to be read, even if a reply starts or ends. */
export const LIVE_PHASE_DWELL_MS = 1000;
/** How long the generic "working" fallback must persist before it replaces a concrete phase. */
export const LIVE_IDLE_GRACE_MS = 1200;

type Surface = "thread" | "summary";

/** Phase identity: changes here are visible transitions; other field changes (thinking preview) pass through. */
function activityIdentity(a: Activity): string {
  switch (a.kind) {
    case "tool":
      return `tool:${a.toolKind}:${a.title}`;
    case "approval":
      return `approval:${a.title ?? ""}`;
    case "question":
      return `question:${a.prompt ?? ""}`;
    case "retrying":
      return `retrying:${a.attempt ?? ""}:${a.message}`;
    default:
      return a.kind;
  }
}

function needsAttention(a: Activity): boolean {
  return a.kind === "approval" || a.kind === "question";
}

function switchesImmediately(shown: Activity, next: Activity, surface: Surface): boolean {
  return (
    needsAttention(next) ||
    needsAttention(shown) ||
    shown.kind === "sending" ||
    (surface === "summary" && (shown.kind === "replying" || next.kind === "replying")) ||
    shown.kind === "retrying" ||
    next.kind === "retrying"
  );
}

/** Delay in ms before `next` should replace `shown`, given how long `shown` has been visible. */
export function settleDelay(shown: Activity, next: Activity, shownForMs: number, surface: Surface): number {
  if (activityIdentity(shown) === activityIdentity(next) || switchesImmediately(shown, next, surface)) return 0;
  const dwell = surface === "thread" ? LIVE_PHASE_DWELL_MS : LIVE_MIN_DWELL_MS;
  const confirm = surface === "thread" ? LIVE_PHASE_CONFIRM_MS : 0;
  // A long-lived label still needs a stable successor. The two waits overlap.
  return Math.max(dwell - shownForMs, next.kind === "working" ? LIVE_IDLE_GRACE_MS : confirm);
}

interface Settled {
  activity: Activity;
  since: number;
}

/** Returns the activity to display for a live turn: the latest phase, debounced for calm transitions. */
export function useSettledActivity(target: Activity, surface: Surface = "summary"): Activity {
  const hidden = useStreamHidden();
  const wasHidden = useRef(hidden);
  const [settled, setSettled] = useState<Settled>(() => ({ activity: target, since: Date.now() }));
  const expiresAt = useRef<number | null>(null);
  const latest = useRef(target);
  latest.current = target;

  const targetId = activityIdentity(target);
  const shownId = activityIdentity(settled.activity);
  const immediate =
    !hidden && targetId !== shownId && (wasHidden.current || switchesImmediately(settled.activity, target, surface));
  if (immediate) {
    // Reveal the current phase without replaying a previous dwell or idle grace period.
    setSettled({ activity: target, since: Date.now() });
  }

  useEffect(() => {
    wasHidden.current = hidden;
    if (hidden || targetId === shownId) {
      expiresAt.current = null;
      return;
    }
    const now = Date.now();
    const delay = settleDelay(settled.activity, latest.current, now - settled.since, surface);
    // A continuous burst of different short calls must not pin a finished command or reply indefinitely.
    if (surface === "thread" && (settled.activity.kind === "tool" || settled.activity.kind === "replying")) {
      expiresAt.current ??= now + LIVE_PHASE_DWELL_MS + LIVE_PHASE_CONFIRM_MS;
      // Even a short reply ends the preceding command. Don't add an idle grace period after its text appears.
      if (latest.current.kind === "replying") expiresAt.current = Math.min(expiresAt.current, now + delay);
    }
    const remaining = expiresAt.current === null ? Infinity : Math.max(0, expiresAt.current - now);
    const wait = Math.min(delay, remaining);
    const timer = setTimeout(() => {
      if (activityIdentity(latest.current) !== targetId) return;
      expiresAt.current = null;
      setSettled({ activity: delay <= remaining ? latest.current : { kind: "working" }, since: Date.now() });
    }, wait);
    return () => clearTimeout(timer);
  }, [hidden, targetId, shownId, settled, surface]);

  return targetId === shownId || immediate ? target : settled.activity;
}
