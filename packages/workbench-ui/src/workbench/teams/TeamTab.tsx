import { HostRequestError } from "@ramulus/client";
import type { TeamCommand } from "@ramulus/core";
import { formatTime } from "@ramulus/i18n/runtime";
import { useLayoutEffect } from "react";
import { useStore } from "zustand";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import { useOptionalUi } from "../../state/ui-store.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { EntityAvatar } from "../../ui/EntityAvatar.tsx";
import { QueueButton, SendButton, StopButton } from "../ComposerButtons.tsx";
import { DraftWelcome } from "../DraftWelcome.tsx";
import { JumpToLatest } from "../JumpToLatest.tsx";
import { LazyComposerEditor } from "../LazyComposerEditor.tsx";
import { useThreadScroll } from "../use-thread-scroll.ts";
import { errorText } from "./error.ts";
import {
  type Draft,
  defaultTab,
  type TeamSession,
  teamTab,
  teamTarget,
  useTeamDirectory,
  useTeamSource,
} from "./sessions.ts";
import { TeamFile } from "./TeamFiles.tsx";
import { Turn } from "./Turn.tsx";
import "./attribution.css";

export function TeamTab({ tabKey }: { tabKey: string }) {
  const api = useShell(),
    t = useT(),
    locale = useLocale();
  const directory = useTeamDirectory(),
    source = useTeamSource(tabKey);
  const { workspace, file } = teamTarget(tabKey);
  const session = source?.session;
  const current = session?.view.workspaces.find((ws) => ws.id === workspace);
  const destination = source && session?.view.workspaces.length && !workspace ? defaultTab(source) : null;
  useLayoutEffect(() => {
    if (destination) api.replaceKey(tabKey, destination);
  }, [api, tabKey, destination]);
  if (source?.connecting || destination)
    return (
      <div className="empty-note" role="status">
        <span className="spin" />
        {t("team.loading")}
      </div>
    );
  if (!source || !session || !current)
    return (
      <EmptyState
        scene="offline"
        surface="stage"
        title={
          source?.error
            ? errorText(t, source.error)
            : t(!source ? "team.denied" : !session ? "team.disconnected" : "team.noSpaces")
        }
        actions={
          <button
            type="button"
            className="btn"
            onClick={() => (source && !session ? directory.open(source.id) : api.openSettings("teams"))}
          >
            {t(source && !session ? "team.open" : "team.title")}
          </button>
        }
      />
    );
  const path = file ? session.paths.get(tabKey) : undefined;
  const view = session.view;
  const scopeKey = JSON.stringify([tabKey, view.authorityId, view.sharingRevision, view.level]);
  return (
    <>
      {source.offline && (
        <div className="notice att" role="status">
          {t("team.offline", { time: formatTime(view.expiresAt, locale) })}
        </div>
      )}
      {file ? (
        path ? (
          <TeamFile key={scopeKey} path={path} workspace={workspace} session={session} />
        ) : (
          <div className="empty-note">
            <button type="button" className="btn" onClick={() => api.setRight(true)}>
              {t("right.files")}
            </button>
          </div>
        )
      ) : (
        <TeamConversation key={scopeKey} tabKey={tabKey} session={session} offline={!!source.offline} />
      )}
    </>
  );
}

const empty: Draft = { text: "" };
export function TeamConversation({
  tabKey,
  session,
  offline,
}: {
  tabKey: string;
  session: TeamSession;
  offline: boolean;
}) {
  const api = useShell(),
    t = useT();
  const { workspace, id, item } = teamTarget(tabKey);
  const { view, connection, drafts } = session;
  const thread = view.threads.find((th) => th.workspaceId === workspace && th.threadId === item);
  const canWrite = view.level === "collaborate";
  const members = new Map(view.members.map((m) => [m.memberId, m.name]));
  const name = (id: string, raw = false) => {
    const value = members.get(id) ?? t("team.former");
    return !raw && id === view.memberId ? t("team.self", { name: value }) : value;
  };
  const draft = useStore(drafts, (s) => s[tabKey] ?? empty);
  const change = (patch: Partial<Draft>) =>
    drafts.setState((s) => ({ [tabKey]: { ...(s[tabKey] ?? empty), ...patch } }));
  const active = thread?.turns.find((turn) => turn.status === "running" || turn.status === "stopping");
  const stoppable = active?.startedByMemberId === view.memberId ? active : null;
  const queued = !!active || thread?.turns.some((turn) => turn.status === "queued");
  const unknown = thread?.turns.some((turn) => turn.status === "unknown");
  const locked = !!(draft.busy || draft.unknown || offline);
  const sendKey = useOptionalUi((s) => s.prefs.sendKey, "enter");
  const env = useDeviceEnvironment();
  const virtual = env.input.keyboardMode === "virtual";
  const { stageRef, scrollRef, colRef, pinned, showJump, pinToLatest, jumpToLatest } = useThreadScroll({
    agentId: tabKey,
    ready: !!thread || !item,
    pendingSend: !!draft.busy,
  });
  // Share the in-flight command and receipt ID across splits, even if a tab is remounted.
  const submit = async (command?: TeamCommand, clear?: () => void): Promise<string | null> => {
    const current = drafts.getState()[tabKey] ?? empty;
    if (!canWrite || current.busy || offline || (command ? !!current.unknown : !current.unknown))
      return t("team.denied");
    const commandId = current.unknown?.id ?? crypto.randomUUID();
    const sent =
      current.unknown?.sent ??
      (command?.type === "agent.create" || command?.type === "agent.send" ? current.text : undefined);
    change({ busy: true, error: null });
    try {
      const result = command ? await connection.command(command, commandId) : await connection.receipt(commandId);
      const value = drafts.getState()[tabKey]?.text;
      drafts.setState({ [tabKey]: { text: sent === value ? "" : (value ?? "") } });
      clear?.();
      if (sent !== undefined) pinToLatest();
      if (!item) api.replaceKey(tabKey, teamTab(id, workspace, result.threadId));
      return null;
    } catch (error) {
      const uncertain = error instanceof HostRequestError && error.code === "team_unknown";
      change({ busy: false, error, ...(uncertain ? { unknown: { id: commandId, sent } } : {}) });
      return errorText(t, error);
    }
  };
  const text = draft.text.trim();
  const valid = !!text && text.length <= 32000;
  const showQueue = queued && !!text;
  const send = () => {
    if (!valid || locked || unknown) return;
    void submit(
      item ? { type: "agent.send", threadId: item, text } : { type: "agent.create", workspaceId: workspace, text },
    );
  };
  const dock = (
    <div className="dock" data-target={tabKey}>
      <div className="dock-in">
        {!!draft.error && (
          <div className="notice err" role="alert">
            {errorText(t, draft.error)}
            {draft.unknown && (
              <button type="button" className="btn sm" disabled={!!draft.busy || offline} onClick={() => void submit()}>
                {t("team.recover")}
              </button>
            )}
          </div>
        )}
        {!canWrite && (
          <div className="blocked-note">
            <Icon name="read" />
            {t("team.readHint")}
          </div>
        )}
        {canWrite && (!item || thread) && !unknown && (
          <div className="composer" data-start={!item ? "label" : undefined} data-has-draft={text ? "true" : undefined}>
            <LazyComposerEditor
              value={draft.text}
              placeholder={t("team.new")}
              ariaLabel={t("team.new")}
              enterKeyHint={virtual || sendKey === "mod-enter" ? "enter" : "send"}
              disabled={!!draft.busy || !!draft.unknown}
              onChange={(text) => change({ text })}
              onKeyDown={(e) => {
                if (virtual || e.key !== "Enter" || e.isComposing || e.keyCode === 229 || e.shiftKey || e.altKey)
                  return false;
                if (sendKey === "mod-enter" && !e.ctrlKey && !e.metaKey) return false;
                if (!e.repeat) send();
                return true;
              }}
            />
            <div className="cbar">
              <div className="l">
                <button
                  type="button"
                  className="btn ghost sm team-audience"
                  data-tip={t("team.history")}
                  aria-label={t("team.history")}
                  onClick={() => api.overlays.toast(t("team.history"))}
                >
                  <Icon name="user" cls="xs" />
                  <span className="ell">{t("team.sharedShort")}</span>
                </button>
              </div>
              <div className="r">
                {showQueue ? (
                  <QueueButton
                    mode="queue"
                    sending={!!draft.busy}
                    label={t("team.queue")}
                    aria-label={t("team.queue")}
                    data-tip={t("composer.queueTip")}
                    disabled={!valid || locked}
                    onClick={send}
                  />
                ) : !stoppable ? (
                  <SendButton
                    sending={!!draft.busy}
                    startLabel={!item ? t("composer.start") : undefined}
                    aria-label={t(queued ? "team.queue" : "team.send")}
                    data-tip={t(queued ? "team.queue" : item ? "team.send" : "composer.start")}
                    disabled={!valid || locked}
                    onClick={send}
                  />
                ) : null}
                {stoppable && (
                  <StopButton
                    stopping={stoppable.status === "stopping"}
                    aria-label={t(stoppable.status === "stopping" ? "team.stopping" : "team.stop")}
                    data-tip={t(stoppable.status === "stopping" ? "composer.stopping" : "composer.stop")}
                    disabled={locked || stoppable.status === "stopping"}
                    onClick={() =>
                      void submit({ type: "agent.stop", threadId: item, expectedTurnId: stoppable.turnId })
                    }
                  />
                )}
              </div>
            </div>
            {text.length > 32000 && (
              <div className="blocked-note err" role="alert">
                {t("team.tooLong")}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
  if (!item && canWrite) {
    const where = view.workspaces.find((ws) => ws.id === workspace)?.name ?? "";
    return (
      <div className="scroll new-agent-scroll team-conv">
        <div className="newwrap" data-shell-swipe="reading">
          <DraftWelcome where={where} compact={env.formFactor === "phone"} />
          {dock}
        </div>
      </div>
    );
  }
  return (
    <div className="conv team-conv">
      <div
        className="scroll-stage"
        data-shell-swipe="reading"
        ref={stageRef}
        data-scroll-top="false"
        data-scroll-bottom="false"
      >
        <div
          className="scroll"
          ref={scrollRef}
          data-auto-scroll={pinned || undefined}
          data-pin={pinned ? "latest" : "reading"}
        >
          <div className="col" ref={colRef} data-ready="true">
            {thread ? (
              thread.turns[0]?.authorMemberId !== thread.createdByMemberId && (
                <div className="team-author">
                  <EntityAvatar seed={thread.createdByMemberId} name={name(thread.createdByMemberId, true)} size="sm" />
                  {t("team.by", { name: name(thread.createdByMemberId) })}
                </div>
              )
            ) : (
              <EmptyState
                scene="conversation"
                surface="stage"
                title={t(item ? "team.threadPending" : "team.noThreads")}
                actions={
                  !item && !canWrite ? (
                    <button type="button" className="btn" onClick={() => api.setRight(true)}>
                      <Icon name="folder" cls="sm" />
                      {t("right.files")}
                    </button>
                  ) : null
                }
              />
            )}
            {thread?.turns.map((turn, index) => (
              <Turn
                key={turn.turnId}
                turn={turn}
                latest={index === thread.turns.length - 1}
                creator={index === 0 && turn.authorMemberId === thread.createdByMemberId}
                threadId={thread.threadId}
                name={name}
                send={submit}
                mine={canWrite && turn.startedByMemberId === view.memberId}
                locked={locked}
              />
            ))}
          </div>
        </div>
        <JumpToLatest visible={showJump} unseen={0} executing={!!queued} onJump={jumpToLatest} />
      </div>
      {dock}
    </div>
  );
}
