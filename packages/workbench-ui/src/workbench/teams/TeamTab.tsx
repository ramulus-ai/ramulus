import { HostRequestError } from "@ramulus/client";
import type { TeamCommand } from "@ramulus/core";
import { formatTime } from "@ramulus/i18n/runtime";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { Markdown } from "../../markdown.tsx";
import { useFormTier, useShell, useTabHidden } from "../../shell/context.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import { primaryChord, resolveShortcutEvent } from "../../state/shortcuts.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { EntityAvatar } from "../../ui/EntityAvatar.tsx";
import { openComposerAttachMenu } from "../ComposerAttachMenu.tsx";
import { QueueButton, SendButton, StopButton } from "../ComposerButtons.tsx";
import { ComposerModeBar } from "../ComposerModeBar.tsx";
import {
  ComposerAddButton,
  ComposerDock,
  ComposerExpandButton,
  ComposerSurface,
  ComposerToolbar,
  useComposerMode,
  useComposerSurface,
} from "../ComposerSurface.tsx";
import { canExpandDraft, handleComposerSendKey } from "../composer-keys.ts";
import { DraftPage, DraftWelcome } from "../DraftWelcome.tsx";
import { type ComposerEditorHandle, LazyComposerEditor } from "../LazyComposerEditor.tsx";
import type { ThreadSelectionQuote } from "../ThreadSelectionBar.tsx";
import { ThreadStage, useThreadFind } from "../ThreadStage.tsx";
import { escapeFindAttr, scrollToFindMatch, useThreadHighlights } from "../thread-find.ts";
import { messageMenuItems, threadMenuTarget } from "../thread-menu.ts";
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
import { TeamTurnNavigator } from "./TeamTurnNavigator.tsx";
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
  const env = useDeviceEnvironment();
  const hidden = useTabHidden();
  const scroll = useThreadScroll({ agentId: tabKey, ready: !!thread || !item, pendingSend: !!draft.busy || !!active });
  const { pinToLatest, scrollRef, detachForNavigation } = scroll;
  const editorRef = useRef<ComposerEditorHandle>(null);
  const find = useThreadFind();
  const { trimmedFindQuery, findOpen, findStepNonce } = find;
  const hits = useMemo(() => {
    const ids: string[] = [];
    if (!findOpen || !trimmedFindQuery) return ids;
    const q = trimmedFindQuery.toLowerCase();
    for (const turn of thread?.turns ?? []) {
      if (turn.text.toLowerCase().includes(q)) ids.push(`user:${turn.turnId}`);
      if (turn.status !== "queued" && turn.reply.toLowerCase().includes(q)) ids.push(`reply:${turn.turnId}`);
    }
    return ids;
  }, [thread?.turns, findOpen, trimmedFindQuery]);
  const hitSet = useMemo(() => new Set(hits), [hits]);
  const activeHit = hits.length ? (hits[find.findIdx % hits.length] ?? null) : null;
  const hit = (id: string) => (id === activeHit ? "active" : hitSet.has(id) ? "match" : undefined);
  const needles = useMemo(() => (trimmedFindQuery ? [trimmedFindQuery] : []), [trimmedFindQuery]);
  useThreadHighlights(scrollRef, needles, activeHit, hidden);
  // Navigate only when the selected result changes. A streaming reply must not pull the reader back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reselecting the only hit also scrolls to it
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (hidden || !activeHit || !viewport) return;
    const row = viewport.querySelector<HTMLElement>(`[data-find-entry="${escapeFindAttr(activeHit)}"]`);
    if (!row) return;
    detachForNavigation();
    if (!scrollToFindMatch(viewport, row, needles)) row.scrollIntoView?.({ block: "center" });
  }, [activeHit, hidden, scrollRef, detachForNavigation, needles, findStepNonce]);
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
    <ComposerDock target={tabKey}>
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
        <TeamComposer
          editorRef={editorRef}
          tabKey={tabKey}
          draft={draft}
          change={change}
          start={!item}
          onFind={find.openFind}
          send={send}
          actions={
            <>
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
                  onClick={() => void submit({ type: "agent.stop", threadId: item, expectedTurnId: stoppable.turnId })}
                />
              )}
            </>
          }
        />
      )}
    </ComposerDock>
  );
  if (!item && canWrite) {
    const where = view.workspaces.find((ws) => ws.id === workspace)?.name ?? "";
    return (
      <DraftPage className="team-conv">
        <DraftWelcome where={where} compact={env.formFactor === "phone"} />
        {dock}
      </DraftPage>
    );
  }
  const onAddToChat = ({ text }: ThreadSelectionQuote, note?: string) => {
    const current = drafts.getState()[tabKey] ?? empty;
    if (current.busy || current.unknown) return;
    const quote = text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    change({ text: [current.text, quote, note].filter(Boolean).join("\n\n") + (note ? "" : "\n\n") });
    requestAnimationFrame(() => editorRef.current?.focus());
  };
  return (
    <ThreadStage
      onContextMenu={(e) => {
        const target = threadMenuTarget(e);
        if (!target) return;
        const row = target.closest<HTMLElement>("[data-msg-turn-id]");
        const turn = thread?.turns.find((turn) => turn.turnId === row?.dataset.msgTurnId);
        const message = row?.dataset.msgRole === "user" ? turn?.text : turn?.reply;
        const items = message
          ? messageMenuItems(
              api,
              row,
              message,
              canWrite && !unknown ? (text) => onAddToChat({ text }) : undefined,
              !!draft.busy || !!draft.unknown,
            )
          : [];
        items.push({
          label: t("chat.find"),
          icon: "search",
          kbd: primaryChord("conversation-find", api.ui.getState().prefs.shortcuts),
          run: find.openFind,
        });
        api.overlays.menu(e.currentTarget, items, { point: { x: e.clientX, y: e.clientY } });
      }}
      scroll={scroll}
      className="team-conv"
      ready={!!thread || !item}
      executing={!!active}
      search={{ find, count: hits.length }}
      overlays={thread && <TeamTurnNavigator turns={thread.turns} scroll={scroll} hidden={hidden || findOpen} />}
      jump={{ visible: scroll.showJump, unseen: 0, executing: !!queued, onJump: () => scroll.jumpToLatest() }}
      selection={
        canWrite && thread && !unknown
          ? {
              disabled: !!draft.busy || !!draft.unknown,
              onAddToChat,
            }
          : undefined
      }
      dock={dock}
    >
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
          userHit={hit(`user:${turn.turnId}`)}
          replyHit={hit(`reply:${turn.turnId}`)}
          latest={index === thread.turns.length - 1}
          creator={index === 0 && turn.authorMemberId === thread.createdByMemberId}
          threadId={thread.threadId}
          name={name}
          send={submit}
          mine={canWrite && turn.startedByMemberId === view.memberId}
          locked={locked}
        />
      ))}
    </ThreadStage>
  );
}

function TeamComposer({
  tabKey,
  draft,
  change,
  start,
  onFind,
  send,
  editorRef,
  actions,
}: {
  tabKey: string;
  draft: Draft;
  change: (patch: Partial<Draft>) => void;
  start: boolean;
  onFind: () => void;
  send: () => void;
  editorRef: React.RefObject<ComposerEditorHandle | null>;
  actions: React.ReactNode;
}) {
  const api = useShell(),
    t = useT(),
    mobile = useFormTier() === "mobile";
  const mode = useComposerMode();
  const surface = useComposerSurface({ ...mode, editorRef, fold: !start, getText: () => draft.text });
  const { editorExpanded, previewMode, setPreviewMode } = mode;
  const { foldedCaretLock, sendKey, isVirtualKb } = surface;
  const disabled = !!draft.busy || !!draft.unknown;
  const text = draft.text.trim();
  const tooLong = text.length > 32000;
  useEffect(() => {
    if (!draft.text) setPreviewMode(false);
  }, [draft.text, setPreviewMode]);
  return (
    <ComposerSurface
      surface={surface}
      target={tabKey}
      blocked={disabled}
      start={start}
      hasText={!!text}
      banner={tooLong || !!draft.error}
    >
      {editorExpanded && (
        <ComposerModeBar
          text={draft.text}
          previewMode={previewMode}
          onChangeMode={(next) => {
            setPreviewMode(next);
            if (!next) requestAnimationFrame(() => editorRef.current?.focus());
          }}
          onFormat={(action) => editorRef.current?.format(action)}
        />
      )}
      {editorExpanded && previewMode && (
        <div className="composer-preview-pane composer-pane-in">
          <Markdown inert text={draft.text} cls="prose-u" />
        </div>
      )}
      <LazyComposerEditor
        ref={editorRef}
        value={draft.text}
        className={editorExpanded && previewMode ? "is-hidden" : undefined}
        placeholder={t("team.new")}
        ariaLabel={t("team.new")}
        expanded={editorExpanded}
        disabled={disabled}
        enterKeyHint={surface.enterKeyHint}
        onChange={(text) => {
          foldedCaretLock.disarm();
          change({ text });
        }}
        onBlur={foldedCaretLock.disarm}
        onKeyDown={(e) => {
          if (e.isComposing || e.keyCode === 229) return false;
          if (
            resolveShortcutEvent(e, api.ui.getState().prefs.shortcuts, { scopes: ["conversation"] }) ===
            "expand-composer"
          ) {
            e.preventDefault();
            surface.toggleEditorExpanded();
            return true;
          }
          return handleComposerSendKey(e, sendKey, isVirtualKb, send);
        }}
      />
      <ComposerToolbar
        mobile={mobile}
        leading={
          <ComposerAddButton
            tip={t("composer.attach.label")}
            openMenu={(anchor) =>
              openComposerAttachMenu(api.overlays, anchor, {
                attachments: [],
                insert: [
                  {
                    id: "expand",
                    label: t(editorExpanded ? "composer.collapse" : "composer.expand"),
                    icon: editorExpanded ? "down" : "up",
                    run: surface.toggleEditorExpanded,
                    kbd: isVirtualKb ? undefined : surface.expandKbd,
                  },
                  {
                    id: "code",
                    label: t("composer.fmtFence"),
                    icon: "code",
                    disabled: disabled || previewMode,
                    run: () => editorRef.current?.format("fence"),
                  },
                  ...(!start ? [{ id: "find", label: t("chat.find"), icon: "search" as const, run: onFind }] : []),
                  {
                    id: "audience",
                    label: t("team.sharedShort"),
                    icon: "user",
                    run: () => api.overlays.toast(t("team.history")),
                  },
                ],
              })
            }
          />
        }
        controls={
          <>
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

            <ComposerExpandButton available={canExpandDraft(draft.text)} surface={surface} />
          </>
        }
      >
        {actions}
      </ComposerToolbar>
      {tooLong && (
        <div className="blocked-note err" role="alert">
          {t("team.tooLong")}
        </div>
      )}
    </ComposerSurface>
  );
}
