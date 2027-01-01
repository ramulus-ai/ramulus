import type { TeamTurn } from "@ramulus/core";
import { useMemo } from "react";
import { useFormTier } from "../../shell/context.ts";
import { previewLines } from "../model/turn-navigation.ts";
import { TurnRail } from "../TurnNavigator.tsx";
import { TurnPreviewContent } from "../TurnPreview.tsx";
import { prefersReducedMotion } from "../use-smooth-stream.ts";
import { type ThreadScrollController, threadReadingInset, threadScrollScale } from "../use-thread-scroll.ts";

// All team turns are in the session snapshot. Never read a personal Host or
// persist shared turn IDs in the personal bookmark store.
export function TeamTurnNavigator({
  turns,
  scroll,
  hidden,
}: {
  turns: readonly TeamTurn[];
  scroll: ThreadScrollController;
  hidden: boolean;
}) {
  const tier = useFormTier();
  const rows = useMemo(() => turns.map((turn, index) => ({ index: index + 1, id: turn.turnId })), [turns]);
  const selectTurn = useMemo(() => {
    const indices = new Map(rows.map((row) => [row.id, row.index]));
    return (entry: string | null) => (entry ? indices.get(entry.slice(entry.indexOf(":") + 1)) : undefined);
  }, [rows]);
  const reading = scroll.pinned ? rows.length : selectTurn(scroll.readingEntryId);
  return (
    <TurnRail
      viewportRef={scroll.scrollRef}
      turns={rows}
      selectTurn={selectTurn}
      scrollingEntry={scroll.pinned ? undefined : scroll.scrollingEntry}
      live={false}
      reading={reading}
      hidden={hidden || tier !== "wide"}
      onJump={(index) => {
        const el = scroll.scrollRef.current;
        const target = el?.querySelectorAll<HTMLElement>("[data-turn-anchor]")[index - 1];
        if (!el || !target) return;
        const rect = el.getBoundingClientRect();
        const top =
          el.scrollTop +
          (target.getBoundingClientRect().top - rect.top) / threadScrollScale(el, rect.height) -
          threadReadingInset(el) -
          12;
        if (top >= el.scrollHeight - el.clientHeight) scroll.jumpToLatest();
        else {
          scroll.detachForNavigation();
          el.scrollTo({ top: Math.max(0, top), behavior: prefersReducedMotion() ? "auto" : "smooth" });
        }
      }}
      renderPreview={({ index, bookmark, onBookmark, onJump }) => {
        const turn = turns[index - 1];
        if (!turn) return null;
        const status = turn.status === "queued" || turn.status === "stopping" ? "running" : turn.status;
        return (
          <TurnPreviewContent
            key={turn.turnId}
            index={index}
            live={status === "running"}
            bookmark={bookmark}
            onBookmark={onBookmark}
            onJump={onJump}
            preview={{
              id: turn.turnId,
              status,
              automatic: false,
              question: previewLines(turn.text).replaceAll("\n", " "),
              answer: previewLines(turn.reply),
            }}
          />
        );
      }}
    />
  );
}
