import type { NativeDeviceAction } from "@ramulus/core";
import type { Point } from "./device-viewport.ts";

type Dispatch = (action: NativeDeviceAction, onSuccess: () => void) => Promise<void>;

// Keep at most the latest movement while awaiting the preceding receipt.
// The release replaces all unsent motion. A quick flick still needs a MOVE
// between DOWN and UP or Android may interpret it as a tap.
export function startDeviceDrag(id: string, origin: Point, dispatch: Dispatch) {
  const contact = crypto.randomUUID();
  let target = origin;
  let last = origin;
  let moved = false;
  let excursion: Point | undefined;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let ended: "up" | "cancel" | undefined;
  let sending = false;
  let closed = false;
  async function pump(keepAlive = false) {
    if (sending || closed) return;
    clearTimeout(hold);
    sending = true;
    try {
      while (!closed) {
        const phase = !begun
          ? "down"
          : ended === "cancel"
            ? "cancel"
            : ended && (moved || !excursion)
              ? "up"
              : keepAlive || target.x !== last.x || target.y !== last.y || ended
                ? "move"
                : undefined;
        if (!phase) break;
        begun = true;
        // Keep an actual intermediate position when a quick drag returns
        // to its origin before DOWN resolves.
        const point =
          phase === "down"
            ? origin
            : phase === "move" && !moved && ended && target.x === origin.x && target.y === origin.y
              ? (excursion ?? target)
              : target;
        keepAlive = false;
        let confirmed = false;
        await dispatch({ kind: "contact", id, contact, phase, ...point }, () => {
          confirmed = true;
        });
        last = point;
        if (phase === "move") moved = true;
        closed = !confirmed || phase === "up" || phase === "cancel";
      }
    } catch {
      // The Host owns cleanup after an unknown outcome. Never repeat a phase.
      closed = true;
    } finally {
      sending = false;
      // Refresh the Host's three-second lease only while a pointer is held.
      if (!closed && !ended) hold = setTimeout(() => void pump(true), 1400);
    }
  }
  let begun = false;
  void pump();
  return (point: Point = target, end?: "up" | "cancel") => {
    if (ended || closed) return;
    if (point.x !== origin.x || point.y !== origin.y) excursion = point;
    target = point;
    ended = end;
    void pump();
  };
}
