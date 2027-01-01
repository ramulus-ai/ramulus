import type { ConversationState } from "@ramulus/client";
import type { RequestAnswer, TeamCommand, TeamRequest, TeamTurn } from "@ramulus/core";
import { formatDateTime, formatTime } from "@ramulus/i18n/runtime";
import { useMemo } from "react";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { EntityAvatar } from "../../ui/EntityAvatar.tsx";
import { LiveActivity } from "../MessageParts.tsx";
import { localizePermissionOption } from "../model/approval-guidance.ts";
import type { Entry } from "../model/entries.ts";
import { QuestionDock } from "../QuestionDock.tsx";
import type { SnapshotActions } from "../Thread.tsx";

export function useTeamMessages(agentId: string, source: readonly TeamTurn[] | undefined) {
  return useMemo(() => {
    const entries: Entry[] = [];
    const conversation: ConversationState = { status: "ready", turns: [], items: [], error: null };
    const byId = new Map<string, TeamTurn>();
    const turns = source ?? [];
    for (const [i, turn] of turns.entries()) {
      const { turnId, at } = turn;
      byId.set(turnId, turn);
      const status = turn.status === "queued" || turn.status === "stopping" ? "running" : turn.status;
      conversation.turns.push({
        id: turnId,
        agentId,
        index: i + 1,
        status,
        startedAt: at,
        endedAt: null,
        message: null,
      });
      const base = { turnId, agentId, createdAt: at };
      const prompt = {
        ...base,
        kind: "user_message" as const,
        id: `user:${turnId}`,
        order: 0,
        text: turn.text,
        mentions: [],
      };
      conversation.items.push(prompt);
      entries.push({ k: "user", id: prompt.id, item: prompt });
      if (turn.status === "queued") continue;
      const reply = {
        ...base,
        kind: "agent_message" as const,
        id: `reply:${turnId}`,
        order: 1,
        text: turn.reply,
        streaming: status === "running",
      };
      conversation.items.push(reply);
      entries.push({
        k: "prose",
        id: reply.id,
        item: reply,
        foot: reply.streaming ? null : { status, message: null, latest: i === turns.length - 1 },
      });
    }
    // Empty replies hold the status and prompts. Only count the first
    // published text as an arrival, even if the turn started much earlier.
    const messages = entries.filter((e) => e.k !== "prose" || e.item.text);
    return { entries, conversation: source ? conversation : undefined, byId, messages };
  }, [agentId, source]);
}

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

export function useTeamAttribution({
  name,
  threadId,
  memberId,
  creatorId,
  send,
  locked,
  byId,
}: {
  name: (id: string, raw?: boolean) => string;
  threadId: string;
  memberId: string | null;
  creatorId: string | undefined;
  send: (command: TeamCommand) => Promise<string | null>;
  locked: boolean;
  byId: ReadonlyMap<string, TeamTurn>;
}): Pick<SnapshotActions, "user" | "reply"> {
  const t = useT(),
    locale = useLocale();
  return {
    user(turnId) {
      const turn = byId.get(turnId);
      if (!turn) return {};
      const mine = turn.startedByMemberId === memberId;
      const target = { threadId, expectedTurnId: turnId };
      const author = name(turn.authorMemberId);
      const started = t("team.started", { name: name(turn.startedByMemberId) });
      const delegated = turn.authorMemberId !== turn.startedByMemberId;
      const creator = turnId === creatorId;
      const queued = turn.status === "queued";
      const status = t("team.queued");
      return {
        label: author,
        byline: (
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
        ),
        time: (
          <time title={formatDateTime(turn.at, locale)} dateTime={new Date(turn.at).toISOString()}>
            {formatTime(turn.at, locale, { hour: "2-digit", minute: "2-digit" })}
          </time>
        ),
        edit:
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
            : undefined,
        receipt: queued && (
          <>
            <Icon name="clock" cls="xs" />
            {status}
          </>
        ),
        withdraw:
          mine && queued ? (
            <button
              type="button"
              className="link-btn"
              disabled={locked}
              onClick={() => send({ type: "agent.followUp.withdraw", ...target })}
            >
              {t("team.withdraw")}
            </button>
          ) : null,
      };
    },
    reply(turnId) {
      const turn = byId.get(turnId);
      if (!turn) return { label: t("team.agent"), status: null, requests: null };
      const mine = turn.startedByMemberId === memberId;
      const target = { threadId, expectedTurnId: turnId };
      const started = t("team.started", { name: name(turn.startedByMemberId) });
      const live = turn.status === "running" || turn.status === "stopping";

      const failed = turn.status === "failed" || turn.status === "unknown";
      const status = t(`team.${turn.status}`);
      const request = mine && turn.requests[0];
      const replying = turn.status === "running" && !!turn.reply && !request;
      const liveLabel = request
        ? t(request.kind === "permission" ? "live.approval" : "live.question")
        : replying
          ? t("live.replying")
          : status;

      return {
        label: t("team.agent"),
        status: live ? (
          <LiveActivity
            label={`${liveLabel} · ${started}`}
            kind={replying ? "replying" : undefined}
            phaseIcon={request ? "waiting" : turn.reply ? "reply" : "think"}
            waiting={!!request}
            active={!request && !turn.reply}
            verbLabel={liveLabel}
          />
        ) : (
          (turn.status !== "completed" || !turn.reply) && (
            <span
              className="turn-status"
              data-s={failed ? "x" : turn.status === "completed" ? "check" : "stop"}
              role="status"
            >
              <Icon name={failed ? "info" : turn.status === "completed" ? "check" : "stop"} />
              <span>{status}</span>
            </span>
          )
        ),
        requests:
          mine &&
          turn.requests.map((r) => (
            <Prompt
              key={r.requestId}
              request={r}
              locked={locked}
              turn={turn}
              threadId={threadId}
              answer={(answer) => send({ type: "agent.answer", ...target, requestId: r.requestId, answer })}
            />
          )),
      };
    },
  };
}
