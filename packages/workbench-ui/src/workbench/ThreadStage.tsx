import type { ComponentProps, KeyboardEvent, MouseEventHandler, PropsWithChildren, ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell, useTabHidden } from "../shell/context.ts";
import { resolveShortcutEvent } from "../state/shortcuts.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { JumpToLatest } from "./JumpToLatest.tsx";
import { ThreadSelectionBar } from "./ThreadSelectionBar.tsx";
import { prefersReducedMotion } from "./use-smooth-stream.ts";
import { type ThreadScrollController, threadReadingInset, threadScrollScale } from "./use-thread-scroll.ts";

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

type ThreadStageProps = PropsWithChildren<{
  scroll: ThreadScrollController;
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
  jump: ComponentProps<typeof JumpToLatest>;
  jumpKey?: string;
  selection?: Omit<ComponentProps<typeof ThreadSelectionBar>, "containerRef" | "scrollRef" | "surface"> | undefined;
  dock: ReactNode;
}>;

// A single reading surface for both session types. Only the contents of the
// transcript and the available actions depend on the source of the thread.
export function ThreadStage({
  scroll,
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
      onContextMenu={onContextMenu}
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
          </div>
        </div>
        {overlays}
        <JumpToLatest key={jumpKey} {...jump} />
        {selection && (
          <ThreadSelectionBar containerRef={stageRef} scrollRef={scrollRef} surface="conversation" {...selection} />
        )}
      </div>
      {dock}
    </div>
  );
}
