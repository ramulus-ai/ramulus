import { degradeRamulusMarkup, type Item, type Turn } from "@ramulus/core";
import { useMemo } from "react";
import { useHostStore, useStreamingItem } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { previewLines, type TurnPreview, turnPreview } from "./model/turn-navigation.ts";
import { ReferenceText } from "./ReferenceText.tsx";

interface TurnPreviewProps {
  agentId: string;
  scope: string;
  turn: Turn | undefined;
  items: readonly Item[];
  index: number;
  live: boolean;
  open: boolean;
  hovering: boolean;
  bookmark: string | undefined;
  onBookmark: (id: string) => void;
  onJump: () => void;
}

export function TurnPreviewCard({
  agentId,
  scope,
  turn,
  items,
  index,
  live,
  open,
  hovering,
  bookmark,
  onBookmark,
  onJump,
}: TurnPreviewProps) {
  const t = useT();
  const host = useHostStore();
  const local = useMemo(() => turn && turnPreview(turn, items), [turn, items]);
  // A pointer sweeping across the rail should not replace or page the reading window.
  const dwell = useDelayedPending(!local && live && open, 65);
  const remote = useHostResource(
    host,
    local ? null : `turn-preview:${scope}:${index}`,
    async (signal) => {
      const page = await host.client.conversation(agentId, { aroundTurn: index, compact: true, limit: 1, signal });
      const turn = page.turns.find((row) => row.index === index);
      if (!turn) throw new Error(t("thread.noPreview"));
      const preview = turnPreview(turn, page.items);
      // Never cache a whole streaming item alongside the short excerpt.
      delete preview.stream;
      return preview;
    },
    { enabled: dwell, staleTimeMs: 30_000, gcTimeMs: 120_000 },
  );
  const preview = local ?? remote.data;
  const stream = useStreamingItem(local?.stream, Boolean(local?.stream));
  const unavailable = !preview && (!live || !!remote.error);
  // Show the tick immediately, but give a cold read time to finish before
  // showing a skeleton. Changing ticks resets both delays via the turn key.
  const slowRead = useDelayedPending(hovering && remote.loading);
  if (hovering && !preview && !unavailable && !slowRead) return null;
  return (
    <TurnPreviewContent
      index={index}
      preview={preview ?? undefined}
      answer={stream ? previewLines(stream.text) : preview?.answer}
      unavailable={unavailable}
      live={live}
      disabled={!local && !live}
      bookmark={bookmark}
      onBookmark={onBookmark}
      onJump={onJump}
    />
  );
}
export function TurnPreviewContent({
  index,
  preview,
  answer = preview?.answer,
  unavailable = false,
  live,
  disabled = false,
  bookmark,
  onBookmark,
  onJump,
}: Pick<TurnPreviewProps, "index" | "live" | "bookmark" | "onBookmark" | "onJump"> & {
  preview: TurnPreview | undefined;
  answer?: string | undefined;
  unavailable?: boolean;
  disabled?: boolean;
}) {
  const t = useT();
  const saved = preview ? bookmark === preview.id : !!bookmark;
  const title = preview?.automatic
    ? t("autoResume.capsule.title")
    : preview?.question || t("context.turnLabel", { n: index });

  const waitingForReply = !answer && preview?.status === "running";
  const loading = live && !unavailable && (!preview || waitingForReply);
  const status = preview?.status ?? "unknown";
  const stateLabel = status === "completed" ? "state.done" : (`state.${status}` as const);
  const excerpt =
    answer || (unavailable || waitingForReply ? t(live ? "thread.noPreview" : "host.disconnected") : t(stateLabel));
  const turnId = preview?.id ?? bookmark;
  const label = t(saved ? "thread.unbookmark" : "thread.bookmark");

  return (
    <>
      <button
        type="button"
        className="turn-preview-copy"
        onClick={onJump}
        disabled={disabled}
        aria-label={t("context.consumerJumpTip", { n: index })}
        aria-description={loading ? t("conv.loading") : degradeRamulusMarkup(`${title} · ${excerpt}`, "plain")}
        aria-busy={loading}
      >
        {preview || unavailable ? (
          <strong dir="auto">
            <ReferenceText text={title} />
          </strong>
        ) : (
          <span className="skel turn-preview-title" />
        )}
        {loading ? (
          <span className="turn-preview-loading" role="status" aria-label={t("conv.loading")}>
            <span className="skel" />
            <span className="skel" />
            <span className="skel" />
          </span>
        ) : (
          <span className="turn-preview-answer" dir="auto">
            <ReferenceText text={excerpt} />
          </span>
        )}
      </button>
      <button
        type="button"
        className="turn-bookmark ibtn"
        aria-label={label}
        aria-pressed={saved}
        disabled={!turnId}
        onClick={() => {
          if (turnId) onBookmark(turnId);
        }}
      >
        <Icon name="bookmark" />
      </button>
    </>
  );
}
