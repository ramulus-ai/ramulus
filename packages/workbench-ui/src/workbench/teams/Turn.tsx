import type { RequestAnswer, TeamCommand, TeamRequest, TeamTurn } from "@ramulus/core";
import { formatDateTime, formatTime } from "@ramulus/i18n/runtime";

import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { Markdown } from "../../markdown.tsx";
import { useShell } from "../../shell/context.ts";
import { EntityAvatar } from "../../ui/EntityAvatar.tsx";
import { writeClipboardText } from "../actions.tsx";
import { AnswerActions, AssistantMessage, LiveActivity, TurnFooter, UserMessage } from "../MessageParts.tsx";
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
  userHit,
  replyHit,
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
  userHit?: "match" | "active" | undefined;
  replyHit?: "match" | "active" | undefined;
}) {
  const t = useT(),
    locale = useLocale();
  const api = useShell();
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
      <UserMessage
        entryId={`user:${turn.turnId}`}
        turnId={turn.turnId}
        label={author}
        text={turn.text}
        inert
        onCopy={copy}
        findState={userHit}
        forceExpanded={!!userHit}
        byline={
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
        }
        time={
          <time title={formatDateTime(turn.at, locale)} dateTime={new Date(turn.at).toISOString()}>
            {formatTime(turn.at, locale, { hour: "2-digit", minute: "2-digit" })}
          </time>
        }
        edit={
          queued && mine
            ? {
                label: t("team.change"),
                submitLabel: t("team.save"),
                cancelLabel: t("team.cancel"),
                placeholder: t("team.change"),
                disabled: locked,
                maxLength: 32000,
                inline: true,
                onSubmit: async (text) => (await send({ type: "agent.followUp.edit", ...target, text })) === null,
              }
            : undefined
        }
        receipt={
          queued && (
            <>
              <Icon name="clock" cls="xs" />
              {status}
            </>
          )
        }
        withdraw={
          mine && queued ? (
            <button
              type="button"
              className="link-btn"
              disabled={locked}
              onClick={() => send({ type: "agent.followUp.withdraw", ...target })}
            >
              {t("team.withdraw")}
            </button>
          ) : null
        }
      />
      {!queued && (
        <AssistantMessage
          role="article"
          aria-label={t("team.agent")}
          turnId={turn.turnId}
          data-find-entry={`reply:${turn.turnId}`}
          data-msg-entry-id={`reply:${turn.turnId}`}
          data-find-hit={replyHit}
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
