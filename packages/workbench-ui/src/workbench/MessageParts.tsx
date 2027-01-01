import { type ComponentPropsWithRef, type ReactNode, useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { useOptionalUi } from "../state/ui-store.ts";
import { ActivityLabel } from "../ui/ActivityLabel.tsx";
import { handleComposerSendKey } from "./composer-keys.ts";
import { extractGoalCommand } from "./GoalDock.tsx";
import { LazyComposerEditor } from "./LazyComposerEditor.tsx";
import { ThreadIcon, type ThreadIconKind } from "./ThreadIcons.tsx";
import { hasRichUserMarkdown, UserMessageContent, type UserMessageContentProps } from "./UserMessageContent.tsx";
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
      <CopyButton text={text} label={t("msg.copyAnswer")} onCopy={onCopy} />
      {children}
    </fieldset>
  );
}

export function MessageBubble({
  rich,
  onToggleActions,
  dir,
  ...content
}: UserMessageContentProps & { rich?: boolean; dir?: "auto" | undefined; onToggleActions: () => void }) {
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

type UserMessageProps = Omit<UserMessageContentProps, "rawMode" | "goalCaption"> & {
  onCopy: (text: string) => void;
  entryId: string;
  turnId: string | undefined;
  label?: string;
  byline?: ReactNode;
  time?: ReactNode;
  findState?: "active" | "match" | undefined;
  fresh?: boolean;
  optimistic?: boolean;
  forking?: boolean | undefined;
  children?: ReactNode;
  branch?: ReactNode;
  more?: ReactNode;
  receipt?: ReactNode;
  withdraw?: ReactNode;
  edit?:
    | {
        label: string;
        submitLabel: string;
        cancelLabel: string;
        disabled?: boolean;
        placeholder: string;
        maxLength?: number;
        inline?: boolean;
        onSubmit: (text: string) => Promise<boolean>;
      }
    | undefined;
};

// The session decides which actions exist. Rendering, touch actions, folding,
// raw text and inline editing share the same lifecycle in both conversations.
export function UserMessage({
  entryId,
  turnId,
  label,
  byline,
  time,
  findState,
  fresh,
  optimistic,
  forking,
  children,
  branch,
  more,
  receipt,
  withdraw,
  edit,
  ...content
}: UserMessageProps) {
  const t = useT(),
    api = useShell();
  const { text, mentions, inert } = content;
  const [rawMode, setRawMode] = useState(false);
  const [actsOpen, setActsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const rowRef = useRef<HTMLElement>(null);
  const hasRichMd = hasRichUserMarkdown(text);
  useEffect(() => {
    const el = rowRef.current;
    if (!el || !hasRichMd) return;
    const toggle = () => setRawMode((v) => !v);
    el.addEventListener("ramulus:toggle-user-raw", toggle);
    return () => el.removeEventListener("ramulus:toggle-user-raw", toggle);
  }, [hasRichMd]);
  const goalCmd = !inert && extractGoalCommand(text, mentions ?? [], rawMode);
  const strippedGoal = goalCmd && !goalCmd.isControl ? goalCmd : null;
  const isEditing = editing && !!edit;
  return (
    <article
      ref={rowRef}
      className="m user"
      aria-label={label}
      data-turn-anchor={entryId}
      data-msg-turn-id={turnId}
      data-msg-entry-id={entryId}
      data-msg-role="user"
      data-user-raw={rawMode ? "true" : undefined}
      data-find-entry={entryId}
      data-find-hit={findState}
      data-fresh={fresh ? "true" : undefined}
      data-optimistic={optimistic ? "true" : undefined}
      data-editing={isEditing ? "true" : undefined}
      data-forking-turn={forking ? "true" : undefined}
      data-acts={actsOpen ? "open" : undefined}
    >
      {byline}
      {isEditing && edit ? (
        <UserMessageEdit text={text} mentions={mentions} edit={edit} close={() => setEditing(false)} />
      ) : (
        <>
          {text ? (
            <MessageBubble
              {...content}
              dir={inert ? "auto" : undefined}
              rich={hasRichMd && !rawMode}
              rawMode={rawMode}
              onToggleActions={() => setActsOpen((v) => !v)}
            />
          ) : null}
          {children}
          {strippedGoal ? (
            <div className="user-goal-caption">
              <Icon name="goal" cls="xs" />
              <span>
                {strippedGoal.name === "goal" ? t("goal.sentAs") : t("goal.sentAsCommand", { cmd: strippedGoal.token })}
              </span>
            </div>
          ) : null}

          <div className="user-foot">
            {branch}
            <fieldset className="msg-acts" aria-label={t("msg.actions")}>
              {time}
              {hasRichMd ? (
                <button
                  type="button"
                  className={`ibtn${rawMode ? " on" : ""}`}
                  aria-pressed={rawMode}
                  data-tip={t(rawMode ? "msg.viewRendered" : "msg.viewRaw")}
                  aria-label={t(rawMode ? "msg.viewRendered" : "msg.viewRaw")}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    triggerHaptic(api.platform, api.ui, "selection");
                    setRawMode((v) => !v);
                  }}
                >
                  <Icon name={rawMode ? "read" : "code"} />
                </button>
              ) : null}

              {edit && !edit.inline && (
                <button
                  type="button"
                  className="ibtn"
                  data-tip={edit.label}
                  aria-label={edit.label}
                  disabled={edit.disabled}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setEditing(true);
                  }}
                >
                  <Icon name="edit" />
                </button>
              )}
              <CopyButton text={text} label={t("msg.copyText")} onCopy={content.onCopy} />
              {more}
            </fieldset>
          </div>
        </>
      )}
      {receipt && (
        <div className="rcpt">
          {receipt}
          {edit?.inline && !editing && (
            <button type="button" className="link-btn" disabled={edit.disabled} onClick={() => setEditing(true)}>
              {edit.label}
            </button>
          )}
          {!editing && withdraw}
        </div>
      )}
    </article>
  );
}

function UserMessageEdit({
  text,
  mentions,
  edit,
  close,
}: Pick<UserMessageContentProps, "text" | "mentions"> & {
  edit: NonNullable<UserMessageProps["edit"]>;
  close: () => void;
}) {
  const [value, setValue] = useState(text);
  const [busy, setBusy] = useState(false);
  const sendKey = useOptionalUi((s) => s.prefs.sendKey, "enter");
  const virtual = useDeviceEnvironment().input.keyboardMode === "virtual";
  const disabled = busy || !!edit.disabled;
  const valid = !!value.trim() && (!edit.maxLength || value.trim().length <= edit.maxLength);
  const submit = async () => {
    if (disabled || !valid) return;
    setBusy(true);
    try {
      if (await edit.onSubmit(value.trim())) close();
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="user-edit-box"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <LazyComposerEditor
        value={value}
        tokens={mentions}
        placeholder={edit.placeholder}
        ariaLabel={edit.label}
        disabled={disabled}
        autoFocus
        onChange={setValue}
        onKeyDown={(e) => {
          if (e.isComposing || e.keyCode === 229) return false;
          if (e.key === "Escape" && !busy) {
            e.preventDefault();
            close();
            return true;
          }
          return handleComposerSendKey(e, sendKey, virtual, () => void submit());
        }}
      />
      <div className="user-edit-acts">
        <button type="button" className="btn xs ghost" disabled={busy} onClick={close}>
          {edit.cancelLabel}
        </button>
        <button type="submit" className="btn xs primary" disabled={disabled || !valid} aria-busy={busy || undefined}>
          {busy ? <span className="spin" /> : null}
          <span>{edit.submitLabel}</span>
        </button>
      </div>
    </form>
  );
}
