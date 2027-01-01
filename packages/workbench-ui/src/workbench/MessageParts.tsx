import { normalizeCodexMarkers } from "@ramulus/core";
import { type ComponentPropsWithRef, type ReactNode, useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { ActivityLabel } from "../ui/ActivityLabel.tsx";
import { ThreadIcon, type ThreadIconKind } from "./ThreadIcons.tsx";
import { UserMessageContent, type UserMessageContentProps } from "./UserMessageContent.tsx";
import { useMessageTap } from "./use-message-tap.ts";

export function AssistantMessage({
  turnId,
  hasFoot,
  streaming,
  ...props
}: ComponentPropsWithRef<"div"> & {
  turnId: string;
  hasFoot: boolean;
  streaming?: boolean | undefined;
}) {
  return (
    <div
      className="m prose"
      data-msg-role="assistant"
      data-msg-turn-id={turnId}
      data-has-foot={hasFoot ? "true" : undefined}
      data-streaming={streaming ? "true" : undefined}
      {...props}
    />
  );
}

export function TurnFooter({ latest, fresh, children }: { latest: boolean; fresh?: boolean; children: ReactNode }) {
  return (
    <div className="turn-foot" data-latest={latest ? "true" : undefined} data-fresh-foot={fresh ? "true" : undefined}>
      {children}
    </div>
  );
}

export function AnswerActions({
  text,
  onCopy,
  children,
}: {
  text: string;
  onCopy: (text: string) => void;
  children?: ReactNode;
}) {
  const t = useT();
  return (
    <fieldset className="msg-acts" aria-label={t("msg.answerActions")}>
      <CopyButton
        text={text}
        label={t("msg.copyAnswer")}
        onCopy={(raw) => onCopy(normalizeCodexMarkers(raw, "display"))}
      />
      {children}
    </fieldset>
  );
}

export function MessageBubble({
  rich,
  onToggleActions,
  dir,
  ...content
}: UserMessageContentProps & { rich?: boolean; dir?: "auto"; onToggleActions: () => void }) {
  const tap = useMessageTap(onToggleActions);
  return (
    /* biome-ignore lint/a11y/useKeyWithClickEvents: reveals touch action bar when hovering is unavailable */
    /* biome-ignore lint/a11y/noStaticElementInteractions: bubble tap toggles touch action bar without hijacking inner controls */
    <div
      className="bubble"
      dir={dir}
      data-rich={rich ? "true" : undefined}
      onPointerDown={tap.onPointerDown}
      onClick={tap.onRelease}
    >
      <UserMessageContent {...content} goalCaption="none" />
    </div>
  );
}

/** Copy icon button that smoothly morphs into a spring checkmark on click for instant feedback. */
export function CopyButton({ text, label, onCopy }: { text: string; label: string; onCopy: (text: string) => void }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  return (
    <button
      type="button"
      className="ibtn copy-btn"
      data-copied={copied ? "true" : undefined}
      data-tip={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onCopy(text);
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, 1500);
      }}
    >
      <span className="copy-ic is-copy" aria-hidden="true">
        <Icon name="copy" />
      </span>
      <span className="copy-ic is-check" aria-hidden="true">
        <Icon name="check" />
      </span>
    </button>
  );
}

export function LiveActivity({
  phaseIcon,
  waiting,
  active,
  verbLabel,
  detailText,
  detailMono,
}: {
  phaseIcon: ThreadIconKind;
  waiting?: boolean;
  active: boolean;
  verbLabel: string;
  detailText?: string | null;
  detailMono?: boolean;
}) {
  return (
    <>
      <span className="live-mark">
        <span key={phaseIcon} className="live-glyph">
          <ThreadIcon kind={phaseIcon} live={!waiting} />
        </span>
      </span>
      <span className="live-activity">
        <b key={phaseIcon} className="ell">
          <ActivityLabel active={active}>{verbLabel}</ActivityLabel>
        </b>
        {detailText ? <span className={`live-detail${detailMono ? " mono" : ""}`}>{detailText}</span> : null}
      </span>
    </>
  );
}
