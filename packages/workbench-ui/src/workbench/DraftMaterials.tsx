import { Component, createRef, type ReactNode } from "react";
import { getActiveCssZoom } from "../shell/context.ts";
import { canAnimateStage } from "../shell/stage-motion.ts";
import { motionTime } from "../ui/gesture-motion.ts";

interface Props {
  className: string;
  count: number;
  children: ReactNode;
}

/** A gallery may skip an attachment still waiting for a local URL. Keep
 * the source indexed by material ID, even after navigating to another slide. */
export function draftThumbnails(button: HTMLElement) {
  const tray = button.closest(".draft-images");
  const result = new Map<string, HTMLElement>();
  for (const tile of tray?.querySelectorAll<HTMLElement>(".draft-image-open[data-image-id]") ?? []) {
    if (tile.dataset.imageId) result.set(tile.dataset.imageId, tile);
  }
  return result;
}

// Relative to the tray, so a moving composer or keyboard doesn't double
// the travel. DOM identity follows the existing keyed chips across wraps.
function positions(tray: HTMLElement) {
  const origin = tray.getBoundingClientRect();
  const points = new Map<HTMLElement, { x: number; y: number }>();
  for (const node of tray.children) {
    if (!(node instanceof HTMLElement)) continue;
    const rect = node.getBoundingClientRect();
    points.set(node, { x: rect.left - origin.left, y: rect.top - origin.top });
  }
  return points;
}

export class DraftMaterials extends Component<Props> {
  private tray = createRef<HTMLDivElement>();
  private moves = new WeakMap<HTMLElement, Animation>();

  override getSnapshotBeforeUpdate(prev: Props) {
    const tray = this.tray.current;
    if (!tray || prev.count === this.props.count || !canAnimateStage() || tray.closest("[inert]")) return null;
    return positions(tray);
  }

  override componentDidUpdate(_prev: Props, _state: unknown, before?: ReturnType<typeof positions> | null) {
    const tray = this.tray.current;
    if (!tray || !before) return;
    for (const node of before.keys()) this.moves.get(node)?.cancel();
    const next = positions(tray);
    const zoom = getActiveCssZoom() || 1;
    const style = getComputedStyle(tray);
    const duration = motionTime(style, "--motion-overlay", 220);
    const easing = style.getPropertyValue("--ease-expo").trim() || "ease-out";
    for (const [node, point] of next) {
      const old = before.get(node);
      if (!old) continue;
      const y = (old.y - point.y) / zoom;
      // A wrap shouldn't drag a file across all the intervening targets.
      const wrapped = Math.abs(y) > 12;
      const x = wrapped ? 0 : (old.x - point.x) / zoom;
      if (Math.abs(x) < 1 && Math.abs(y) < 1) continue;
      const dy = Math.max(-12, Math.min(y, 12));
      this.moves.set(
        node,
        node.animate(
          [
            { translate: `${x}px ${dy}px`, opacity: wrapped ? 0.55 : 1 },
            { translate: "0 0", opacity: 1 },
          ],
          { duration, easing },
        ),
      );
    }
  }

  override render() {
    return (
      <div ref={this.tray} className={this.props.className}>
        {this.props.children}
      </div>
    );
  }
}
