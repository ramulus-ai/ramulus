import type { RequestAnswer, TeamCommand, TeamRequest, TeamTurn } from "@ramulus/core";
import { formatDateTime, formatTime } from "@ramulus/i18n/runtime";
import { useState } from "react";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { Markdown } from "../../markdown.tsx";
import { useShell } from "../../shell/context.ts";
import { EntityAvatar } from "../../ui/EntityAvatar.tsx";
import { writeClipboardText } from "../actions.tsx";
import {
  AnswerActions,
  AssistantMessage,
  CopyButton,
  LiveActivity,
  MessageBubble,
  TurnFooter,
} from "../MessageParts.tsx";
import { localizePermissionOption } from "../model/approval-guidance.ts";
import { QuestionDock } from "../QuestionDock.tsx";

function Prompt({
  request,
  answer,
  locked,
  turn,
  threadId,
}: {
  request: TeamRequest;
  answer: (value: RequestAnswer) => Promise<string | null>;
  locked: boolean;
  turn: TeamTurn;
  threadId: string;
}) {
  const t = useT();
  if (request.kind === "permission")
    return (
      <div className="notice att team-approval">
        <b>{request.title}</b>
        {request.detail && <pre>{request.detail}</pre>}
        <div className="acts">
          {!request.options.length && <p>{t("team.blocked")}</p>}
          {request.options.map((option) => {
            const label = localizePermissionOption(option, t);
            return (
              <button
                type="button"
                disabled={locked}
                className="btn sm"
                key={option.id}
                title={label.hint}
                onClick={() => void answer({ kind: "permission", optionId: option.id })}
              >
                <Icon name={label.icon} cls="xs" />
                {label.label}
              </button>
            );
          })}
        </div>
      </div>
    );
  if (request.questions.some((q) => q.fieldKind === "secret" || q.fieldKind === "url" || q.url))
    return <p className="notice att">{t("team.blocked")}</p>;
  return (
    <QuestionDock
      variant="inline"
      canAnswer={!locked}
      item={{
        ...request,
        id: request.requestId,
        agentId: threadId,
        turnId: turn.turnId,
        order: 0,
        createdAt: turn.at,
        status: "pending",
        answers: null,
      }}
      onAnswer={(_, answers) => answer({ kind: "question", answers })}
    />
  );
}

export function Turn({
  turn,
  send,
  name,
  threadId,
  mine,
  creator,
  latest,
  locked,
}: {
  turn: TeamTurn;
  send: (command: TeamCommand, clear?: () => void) => Promise<string | null>;
  locked: boolean;
  name: (id: string, raw?: boolean) => string;
  threadId: string;
  mine: boolean;
  creator: boolean;
  latest: boolean;
}) {
  const t = useT(),
    locale = useLocale();
  const api = useShell();
  const [editing, setEditing] = useState(false);
  const [actsOpen, setActsOpen] = useState(false);
  const target = { threadId, expectedTurnId: turn.turnId };
  const author = name(turn.authorMemberId);
  const started = t("team.started", { name: name(turn.startedByMemberId) });
  const delegated = turn.authorMemberId !== turn.startedByMemberId;
  const live = turn.status === "running" || turn.status === "stopping";
  const queued = turn.status === "queued";
  const failed = turn.status === "failed" || turn.status === "unknown";
  const status = t(`team.${turn.status}`);
  const request = mine && turn.requests[0];
  const replying = turn.status === "running" && !!turn.reply && !request;
  const liveLabel = request
    ? t(request.kind === "permission" ? "live.approval" : "live.question")
    : replying
      ? t("live.replying")
      : status;
  const copy = (text: string) => {
    void writeClipboardText(text).then((ok) => {
      if (ok) api.overlays.toast(t("msg.copied"));
    });
  };
  return (
    <>
      <article className="m user" data-msg-role="user" data-acts={actsOpen ? "open" : undefined} aria-label={author}>
        <div className="team-author">
          {delegated && (
            <span className="ell" title={started}>
              {started}
            </span>
          )}
          {creator && <span>{t("team.creator")}</span>}
          <b className="ell" title={author}>
            {author}
          </b>
          <EntityAvatar seed={turn.authorMemberId} name={name(turn.authorMemberId, true)} size="md" />
        </div>
        {editing && mine && queued ? (
          <form
            className="user-edit-box"
            onSubmit={(e) => {
              e.preventDefault();
              void send(
                { type: "agent.followUp.edit", ...target, text: String(new FormData(e.currentTarget).get("edit")) },
                () => setEditing(false),
              );
            }}
          >
            <textarea
              className="input user-edit-input"
              required
              maxLength={32000}
              name="edit"
              aria-label={t("team.change")}
              defaultValue={turn.text}
            />
            <div className="user-edit-acts">
              <button type="button" className="btn xs ghost" disabled={locked} onClick={() => setEditing(false)}>
                {t("team.cancel")}
              </button>
              <button type="submit" className="btn xs primary" disabled={locked}>
                {t("team.save")}
              </button>
            </div>
          </form>
        ) : (
          <>
            <MessageBubble text={turn.text} rawMode dir="auto" onToggleActions={() => setActsOpen((open) => !open)} />
            <div className="user-foot">
              <fieldset className="msg-acts" aria-label={t("msg.actions")}>
                <time title={formatDateTime(turn.at, locale)} dateTime={new Date(turn.at).toISOString()}>
                  {formatTime(turn.at, locale, { hour: "2-digit", minute: "2-digit" })}
                </time>
                <CopyButton text={turn.text} label={t("msg.copyText")} onCopy={copy} />
              </fieldset>
            </div>
          </>
        )}
        {queued && (
          <div className="rcpt">
            <Icon name="clock" cls="xs" />
            {status}
            {mine && !editing && (
              <>
                <button type="button" className="link-btn" disabled={locked} onClick={() => setEditing(true)}>
                  {t("team.change")}
                </button>
                <button
                  type="button"
                  className="link-btn"
                  disabled={locked}
                  onClick={() => send({ type: "agent.followUp.withdraw", ...target })}
                >
                  {t("team.withdraw")}
                </button>
              </>
            )}
          </div>
        )}
      </article>
      {!queued && (
        <AssistantMessage
          role="article"
          aria-label={t("team.agent")}
          turnId={turn.turnId}
          hasFoot={!live}
          streaming={live}
        >
          {turn.reply && <Markdown inert text={turn.reply} cls="prose-a" streaming={live} onCopy={copy} />}
          {live ? (
            <div
              className="live"
              data-s={request ? "waiting" : "running"}
              data-kind={replying ? "replying" : undefined}
              role="status"
              aria-label={`${liveLabel} · ${started}`}
            >
              <LiveActivity
                phaseIcon={request ? "waiting" : turn.reply ? "reply" : "think"}
                waiting={!!request}
                active={!request && !turn.reply}
                verbLabel={liveLabel}
              />
            </div>
          ) : (
            <TurnFooter latest={latest}>
              {(turn.status !== "completed" || !turn.reply) && (
                <span
                  className="turn-status"
                  data-s={failed ? "x" : turn.status === "completed" ? "check" : "stop"}
                  role="status"
                >
                  <Icon name={failed ? "info" : turn.status === "completed" ? "check" : "stop"} />
                  <span>{status}</span>
                </span>
              )}
              {turn.reply && <AnswerActions text={turn.reply} onCopy={copy} />}
            </TurnFooter>
          )}
          {mine &&
            turn.requests.map((r) => (
              <Prompt
                key={r.requestId}
                request={r}
                locked={locked}
                turn={turn}
                threadId={threadId}
                answer={(answer) => send({ type: "agent.answer", ...target, requestId: r.requestId, answer })}
              />
            ))}
        </AssistantMessage>
      )}
    </>
  );
}
