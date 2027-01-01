import type { PropsWithChildren } from "react";
import type { ThreadScrollController } from "./use-thread-scroll.ts";

// The shell takes horizontal gestures here. Keep the composer outside this surface.
export function ThreadStage({ stageRef, children }: PropsWithChildren<Pick<ThreadScrollController, "stageRef">>) {
  return (
    <div
      className="scroll-stage"
      data-shell-swipe="reading"
      ref={stageRef}
      data-scroll-top="false"
      data-scroll-bottom="false"
    >
      {children}
    </div>
  );
}

// Keep the scroll controller, CSS masks and follow-tail animations on the same pin state.
export function ThreadScroll({
  scrollRef,
  pinned,
  children,
}: PropsWithChildren<Pick<ThreadScrollController, "scrollRef" | "pinned">>) {
  return (
    <div
      className="scroll"
      ref={scrollRef}
      data-auto-scroll={pinned || undefined}
      data-pin={pinned ? "latest" : "reading"}
    >
      {children}
    </div>
  );
}
