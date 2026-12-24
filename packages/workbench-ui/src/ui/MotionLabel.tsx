import { Component, createRef, type ReactNode } from "react";
import { canAnimateStage } from "../shell/stage-motion.ts";
import { motionTime } from "./gesture-motion.ts";

interface Props {
  className: string;
  value: string;
  children?: ReactNode;
}

/** Keep the same accessible label and animate its bounds only when the
 * actual text changes. Resizes and initial hydration need no observation. */
export class MotionLabel extends Component<Props> {
  private node = createRef<HTMLSpanElement>();
  private animation?: Animation;

  override getSnapshotBeforeUpdate(prev: Props) {
    const node = this.node.current;
    if (!node || prev.value === this.props.value || !canAnimateStage() || node.closest("[inert]")) return null;
    return node.offsetWidth;
  }

  override componentDidUpdate(prev: Props, _state: unknown, from?: number | null) {
    if (prev.value === this.props.value) return;
    this.animation?.cancel();
    const node = this.node.current;
    if (!node || !from) return;
    const to = node.offsetWidth;
    if (!to) return;
    const style = getComputedStyle(node);
    this.animation = node.animate(
      [
        { width: `${from}px`, opacity: 0.65, translate: "0 3px" },
        { width: `${to}px`, opacity: 1, translate: "0 0" },
      ],
      {
        duration: motionTime(style, "--motion-overlay", 220),
        easing: style.getPropertyValue("--ease-standard").trim() || "ease-out",
      },
    );
  }

  override componentWillUnmount() {
    this.animation?.cancel();
  }

  override render() {
    return (
      <span ref={this.node} className={this.props.className}>
        {this.props.children ?? this.props.value}
      </span>
    );
  }
}
