import type { ConversationState } from "@ramulus/client";
import type { ComponentProps, KeyboardEvent, MouseEventHandler, PropsWithChildren, ReactNode } from "react";
import {
  type ContextType,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { WorkspaceFileLookupContext } from "../model/workspace-files.ts";
import { useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { primaryChord, resolveShortcutEvent } from "../state/shortcuts.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { JumpToLatest } from "./JumpToLatest.tsx";
import {
  type ConversationJumpRequest,
  consumeConversationJump,
  peekConversationJump,
  subscribeConversationJump,
} from "./model/conversation-jump.ts";
import { type Entry, entryKey } from "./model/entries.ts";
import {
  type SnapshotActions,
  type ThreadActions,
  type ThreadMeta,
  ThreadView,
  type ThreadViewHandle,
} from "./Thread.tsx";
import { ThreadSelectionBar } from "./ThreadSelectionBar.tsx";
import { TurnNavigator } from "./TurnNavigator.tsx";
import { copyMessage, messageMenuItems, threadMenuTarget } from "./thread-menu.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";
import {
  type ThreadScrollController,
  threadReadingInset,
  threadScrollScale,
  useThreadArrivals,
  useThreadScroll,
  useUnseenReplies,
} from "./use-thread-scroll.ts";

// Opening from a list targets the latest reply in exactly one pane. Switching
// tabs keeps the saved reading position. Search jumps take precedence.
export function useThreadNavigation(
  id: string,
  paneId: string | undefined,
  openLatest: () => void,
  onJump?: (request: ConversationJumpRequest) => void,
) {
  const hidden = useTabHidden();
  const enter = useCallback(() => {
    if (!paneId || hidden || peekConversationJump(id)?.latestInPane !== paneId) return;
    consumeConversationJump(id);
    openLatest();
  }, [id, paneId, hidden, openLatest]);
  useLayoutEffect(enter, [enter]);
  useEffect(() => {
    const ingest = () => {
      const pending = peekConversationJump(id);
      if (pending?.latestInPane) return enter();
      if (pending?.targetPane && (hidden || pending.targetPane !== paneId)) return;
      const request = onJump && consumeConversationJump(id);
      if (request) onJump(request);
    };
    ingest();
    return subscribeConversationJump(id, ingest);
  }, [id, enter, onJump, hidden, paneId]);
}

export function useThreadFind() {
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIdx, setFindIdx] = useState(0);
  const [findStepNonce, setFindStepNonce] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);
  const openFind = useCallback(() => {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindIdx(0);
    setFindStepNonce(0);
  }, []);
  const step = useCallback((delta: number, count: number) => {
    if (count === 0) return;
    setFindIdx((i) => (((i + delta) % count) + count) % count);
    setFindStepNonce((n) => n + 1);
  }, []);
  return {
    findOpen,
    findQuery,
    trimmedFindQuery: findQuery.trim(),
    findIdx,
    findStepNonce,
    findInputRef,
    openFind,
    closeFind,
    step,
    setFindOpen,
    setFindQuery,
    setFindIdx,
  };
}

type FindState = ReturnType<typeof useThreadFind>;
type SearchProps = {
  find: FindState;
  count: number;
  searching?: boolean;
  onClose?: () => void;
  onQueryChange?: () => void;
  onStep?: () => void;
  scopes?: ReactNode;
};

function ThreadFindBar({
  find,
  count,
  searching: findSearching,
  onClose: closeFind = find.closeFind,
  onQueryChange,
  onStep,
  scopes,
  children,
}: PropsWithChildren<SearchProps>) {
  const { findInputRef, findQuery, trimmedFindQuery, setFindQuery, setFindIdx, findIdx } = find;
  const safeFindIdx = count ? findIdx % count : 0;
  const t = useT();
  const stepFind = (delta: number) => {
    onStep?.();
    find.step(delta, count);
  };
  return (
    <search className="conv-findbar" aria-label={t("chat.find")}>
      <div className="conv-findbar-row">
        <Icon name="search" cls="sm" />
        <input
          ref={findInputRef}
          className="conv-findbar-input"
          type="text"
          value={findQuery}
          placeholder={t("chat.findPlaceholder")}
          aria-label={t("chat.find")}
          onChange={(ev) => {
            const value = ev.currentTarget.value;
            if (value.trim() !== trimmedFindQuery) {
              onQueryChange?.();
              setFindIdx(0);
            }
            setFindQuery(value);
          }}
          onKeyDown={(ev) => {
            if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
            if (ev.key === "Escape") {
              ev.preventDefault();
              ev.stopPropagation();
              closeFind();
            } else if (ev.key === "Enter") {
              ev.preventDefault();
              stepFind(ev.shiftKey ? -1 : 1);
            }
          }}
        />
        {trimmedFindQuery ? (
          <span className="conv-findbar-count num" aria-live="polite">
            {findSearching ? (
              <SurfacePending variant="inline" labelKey="chat.findSearching" />
            ) : count > 0 ? (
              t("chat.findMatches", { current: safeFindIdx + 1, total: count })
            ) : (
              t("chat.findNoMatches")
            )}
          </span>
        ) : null}
        <span className="conv-findbar-sep" aria-hidden="true" />
        <button
          type="button"
          className="ibtn sm"
          aria-label={t("chat.findPrev")}
          data-tip={t("chat.findPrev")}
          disabled={count === 0}
          onClick={() => stepFind(-1)}
        >
          <Icon name="arrowUp" cls="xs" />
        </button>
        <button
          type="button"
          className="ibtn sm"
          aria-label={t("chat.findNext")}
          data-tip={t("chat.findNext")}
          disabled={count === 0}
          onClick={() => stepFind(1)}
        >
          <Icon name="arrowDown" cls="xs" />
        </button>
        <button
          type="button"
          className="ibtn sm"
          aria-label={t("common.close")}
          data-tip={t("common.close")}
          onClick={closeFind}
        >
          <Icon name="x" cls="xs" />
        </button>
      </div>

      {scopes}
      {children}
    </search>
  );
}

export function useThreadReader(options: Parameters<typeof useThreadScroll>[0]) {
  const threadRef = useRef<ThreadViewHandle>(null);
  const scroll = useThreadScroll({
    ...options,
    offsetForAnchor: (anchor) => threadRef.current?.offsetForAnchor(anchor),
  });
  const [jumpDockKey, setJumpDockKey] = useState(0);
  const { jumpToLatest } = scroll;
  const enterAtLatest = useCallback(() => {
    // Discard the old button's exit animation together with its scroll position.
    setJumpDockKey((key) => key + 1);
    jumpToLatest("instant");
  }, [jumpToLatest]);
  return { scroll, threadRef, enterAtLatest, jumpKey: `${options.agentId}:${jumpDockKey}` };
}

export function useThreadRows(
  agentId: string,
  threadConv: ConversationState | undefined,
  entries: Entry[],
  scroll: ThreadScrollController,
  messages: readonly Entry[] = entries,
) {
  const { readingEntryId, pinned } = scroll;
  const threadReady = threadConv?.status === "ready";
  const readingTail = pinned && threadReady && !threadConv?.hasNewer;
  const lastEntryIds = useRef<string[]>([]);
  const entryIds = useMemo(() => {
    const ids = lastEntryIds.current;
    if (ids.length === messages.length && messages.every((e, i) => entryKey(e) === ids[i])) return ids;
    lastEntryIds.current = messages.map(entryKey);
    return lastEntryIds.current;
  }, [messages]);
  const readingTurn = useMemo(() => {
    if (!threadConv || threadConv.status !== "ready") return undefined;
    if (readingTail) return threadConv.turns.at(-1);
    if (!readingEntryId) return undefined;
    const item = threadConv.items.find((item) => item.id === readingEntryId);
    const entry = !item && entries.find((entry) => entry.id === readingEntryId);
    const turnId =
      item?.turnId ||
      (entry &&
        ("turnId" in entry
          ? entry.turnId
          : "turn" in entry
            ? entry.turn.id
            : "items" in entry
              ? entry.items[0]?.turnId
              : undefined));
    return turnId ? threadConv.turns.find((turn) => turn.id === turnId) : undefined;
  }, [entries, readingEntryId, readingTail, threadConv]);
  const { freshIds, prependedIds } = useThreadArrivals(agentId, threadReady, entryIds, Boolean(threadConv?.cached));
  const replyIds = useMemo(() => messages.flatMap((e) => (e.k === "prose" ? [e.id] : [])), [messages]);
  const unseenReplies = useUnseenReplies(
    agentId,
    replyIds,
    freshIds,
    !pinned && threadReady && !threadConv?.cached && !threadConv?.hasNewer,
  );

  return { entries, readingTurn, readingTail, freshIds, prependedIds, unseenReplies, conversation: threadConv };
}

type ThreadStageProps = PropsWithChildren<{
  scroll: ThreadScrollController;
  rows: ReturnType<typeof useThreadRows>;
  threadRef: RefObject<ThreadViewHandle | null>;
  actions: ThreadActions | Omit<SnapshotActions, "more" | "copy"> | null | undefined;
  meta: ThreadMeta;
  afterThread?: ReactNode;
  fileLookup?: ContextType<typeof WorkspaceFileLookupContext>;
  navigation?: {
    scope: string;
    agentId: string;
    conversation: ConversationState;
    target?: number | undefined;
    hidden: boolean;
    live: boolean;
    onJump: (index: number) => void;
  } | null;

  search: SearchProps;
  onNavigate?: () => void;
  onSelectionChange?: (selected: boolean) => void;
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  className?: string;
  executing: boolean;
  ready: boolean;
  loading?: boolean;
  reveal?: boolean;
  empty?: boolean;
  follow?: boolean;
  beforeFind?: ReactNode;
  notice?: ReactNode;
  above?: ReactNode;
  overlays?: ReactNode;
  jump: Pick<ComponentProps<typeof JumpToLatest>, "visible" | "attention" | "onJump">;
  jumpKey?: string;
  selection?: Omit<ComponentProps<typeof ThreadSelectionBar>, "containerRef" | "scrollRef" | "surface"> | undefined;
  dock: ReactNode;
}>;

// A single reading surface for both session types. Only the contents of the
// transcript and the available actions depend on the source of the thread.
export function ThreadStage({
  scroll,
  rows,
  threadRef,
  actions,
  meta,
  afterThread,
  fileLookup,
  navigation,
  search,
  onNavigate,
  onSelectionChange,
  onContextMenu,
  className,
  executing,
  ready,
  loading,
  reveal,
  empty,
  follow = true,
  beforeFind,
  notice,
  above,
  overlays,
  jump,
  jumpKey,
  selection,
  dock,
  children,
}: ThreadStageProps) {
  const api = useShell();
  const { findOpen, openFind } = search.find;
  const tier = useFormTier();
  const { entries, readingTurn, readingTail, freshIds, prependedIds, conversation } = rows;
  const menuItems = (text: string, row?: HTMLElement | null) => {
    const items = text
      ? messageMenuItems(
          api,
          row,
          text,
          selection ? (text) => selection.onAddToChat({ text }) : undefined,
          selection?.disabled,
        )
      : [];
    items.push({
      label: api.t("chat.find"),
      icon: "search",
      kbd: primaryChord("conversation-find", api.ui.getState().prefs.shortcuts),
      run: openFind,
    });
    return items;
  };
  const onMessageMenu: MouseEventHandler<HTMLDivElement> = (event) => {
    const target = threadMenuTarget(event, conversation?.items);
    if (target)
      api.overlays.menu(event.currentTarget, menuItems(target.msgText, target.msgEl), { point: target.point });
  };
  const nav =
    navigation ??
    (actions && "threadId" in actions && conversation
      ? {
          scope: actions.threadId,
          conversation,
          live: false,
          hidden: false,
          target: undefined,
          onJump: (index: number) => {
            const turn = conversation.turns[index - 1];
            const item = turn && conversation.items.find((item) => item.turnId === turn.id);
            if (!item) return;
            scroll.detachForNavigation();
            threadRef.current?.scrollToEntry(item.id, { align: "start" });
          },
        }
      : null);

  const closeFind = search.onClose ?? search.find.closeFind;
  const { stageRef, scrollRef, colRef, setTextSelection } = scroll;
  const hidden = useTabHidden();
  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || hidden || !ready) return;
    const doc = viewport.ownerDocument;
    let active = false;
    const update = (next: boolean) => {
      if (active === next) return;
      active = next;
      setTextSelection(next);
      onSelectionChange?.(next);
    };
    const readSelection = () => {
      const selection = doc.getSelection();
      update(
        Boolean(
          selection &&
            !selection.isCollapsed &&
            (viewport.contains(selection.anchorNode) || viewport.contains(selection.focusNode)),
        ),
      );
    };
    readSelection();
    doc.addEventListener("selectionchange", readSelection);
    return () => {
      doc.removeEventListener("selectionchange", readSelection);
      update(false);
    };
  }, [onSelectionChange, hidden, scrollRef, setTextSelection, ready]);

  const pinned = scroll.pinned && follow;
  const onThreadKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && findOpen && !e.defaultPrevented) {
      e.preventDefault();
      e.stopPropagation();
      closeFind();
      return;
    }
    const action = resolveShortcutEvent(e, api.ui.getState().prefs.shortcuts, { scopes: ["conversation"] });
    if (action === "conversation-find") {
      e.preventDefault();
      e.stopPropagation();
      openFind();
      return;
    }
    if (action !== "prev-turn" && action !== "next-turn") return;
    const scroller = scroll.scrollRef.current;
    if (!scroller) return;
    const anchors = Array.from(scroller.querySelectorAll<HTMLElement>("[data-turn-anchor]"));
    if (anchors.length === 0) return;
    e.preventDefault();
    const sRect = scroller.getBoundingClientRect();
    const scale = threadScrollScale(scroller, sRect.height);
    const currentTop = scroller.scrollTop;
    const inset = threadReadingInset(scroller);
    const tops = anchors.map((el) => (el.getBoundingClientRect().top - sRect.top) / scale + currentTop - inset);
    const target =
      action === "prev-turn"
        ? tops.findLast((top) => top < currentTop - 16)
        : tops.find((top) => top > currentTop + 24);
    if (target === undefined) return;
    onNavigate?.();
    // Stop the live follow loop before giving the browser a scroll target.
    // Otherwise the next streamed line can cancel the shortcut mid-glide.
    const top = Math.max(0, target - 12);
    if (top >= scroller.scrollHeight - scroller.clientHeight) scroll.jumpToLatest();
    else {
      scroll.detachForNavigation();
      scroller.scrollTo({ top, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    }
  };
  return (
    /* biome-ignore lint/a11y/noStaticElementInteractions: delegates conversation keyboard shortcuts and context menus */
    <div
      className={className ? `conv ${className}` : "conv"}
      data-executing={executing}
      onKeyDown={onThreadKeyDown}
      onContextMenu={onContextMenu ?? onMessageMenu}
    >
      <div
        className="scroll-stage"
        data-shell-swipe="reading"
        ref={stageRef}
        data-scroll-top="false"
        data-scroll-bottom="false"
      >
        {beforeFind}
        {findOpen ? <ThreadFindBar {...search}>{notice}</ThreadFindBar> : notice}
        {above}
        <div
          className="scroll"
          ref={scrollRef}
          data-auto-scroll={pinned || undefined}
          data-pin={pinned ? "latest" : "reading"}
        >
          <div
            className="col"
            ref={colRef}
            data-ready={ready ? "true" : undefined}
            data-reveal={reveal ? "fade" : undefined}
            data-loading={loading ? "true" : undefined}
            data-empty-conv={empty ? "true" : undefined}
          >
            {children}
            {actions && (
              <WorkspaceFileLookupContext.Provider value={fileLookup ?? null}>
                <ThreadView
                  ref={threadRef}
                  entries={entries}
                  actions={
                    "threadId" in actions
                      ? { ...actions, copy: (text) => copyMessage(api, text), more: menuItems }
                      : actions
                  }
                  meta={meta}
                  freshIds={freshIds}
                  prependedIds={prependedIds}
                  initialPinned={scroll.pinned}
                  pinned={scroll.pinned}
                  hasMore={!!conversation?.hasMore}
                  hasNewer={!!conversation?.hasNewer}
                  revealTail={reveal}
                  scrollRef={scrollRef}
                />
              </WorkspaceFileLookupContext.Provider>
            )}
            {afterThread}
          </div>
        </div>
        {nav && (
          <TurnNavigator
            key={nav.scope}
            scope={nav.scope}
            agentId={"agentId" in nav ? nav.agentId : undefined}
            conversation={nav.conversation}
            live={nav.live}
            entries={entries}
            onJump={nav.onJump}
            hidden={tier !== "wide" || hidden || findOpen || nav.hidden}
            viewportRef={scrollRef}
            reading={nav.target ?? readingTurn?.index}
            scrollingEntry={nav.target == null && !readingTail ? scroll.scrollingEntry : undefined}
          />
        )}
        {overlays}
        <JumpToLatest key={jumpKey} executing={executing} unseen={rows.unseenReplies} {...jump} />
        {selection && (
          <ThreadSelectionBar containerRef={stageRef} scrollRef={scrollRef} surface="conversation" {...selection} />
        )}
      </div>
      {dock}
    </div>
  );
}
