// Concentric History session card stream, search match snippets with safe <mark> highlights,
// context menus, cursor pagination, empty/loading states, and Tier 4 floating glass batch bar.

import { newCommandId } from "@ramulus/client";
import {
  type HighlightRange,
  type HistorySessionSummary,
  parseHistoryQuery,
  parseSessionIdentifier,
  splitHostScope,
} from "@ramulus/core";
import {
  Fragment,
  type MouseEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { runCommand, useHostStore, useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Glyph, Icon } from "../../icons.tsx";
import { historyCopyItems } from "../../model/entity-copy.ts";
import { useShell } from "../../shell/context.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { LoadMoreButton } from "../../ui/LoadMoreButton.tsx";
import { MeasuredRows } from "../../ui/MeasuredRows.tsx";
import { foldSubmenu, type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { useDelayedPending } from "../../ui/use-delayed-pending.ts";
import { HostChip } from "../../workbench/HostChip.tsx";
import type { HistoryRows } from "./history-rows.ts";
import { openLocalSessionImportDialog } from "./QuickHistoryImport.tsx";
import {
  fileBasename,
  formatCostUsd,
  formatExactTimestamp,
  formatRelativeTime,
  formatTokensCompact,
  HISTORY_FIELD_LABELS,
  type HistoryPreviewJump,
  splitHighlightSegments,
  useHistoryUi,
} from "./store.ts";

export interface HistorySessionActions {
  openInWorkbench: (session: HistorySessionSummary, jump?: HistoryPreviewJump) => void;
  restoreAndOpen: (session: HistorySessionSummary, jump?: HistoryPreviewJump) => Promise<void>;
  forkSession: (session: HistorySessionSummary, fromTurnId?: string | null) => Promise<string | null | undefined>;
  copyContext: (session: HistorySessionSummary, upToTurnId?: string | null) => Promise<void>;
  handOff: (session: HistorySessionSummary, upToTurnId?: string | null) => Promise<void>;
  exportSession: (session: HistorySessionSummary, format: "markdown" | "json") => Promise<void>;
  archiveSingle: (session: HistorySessionSummary) => Promise<void>;
}

/** Safe pure-React text highlighter using exact UTF-16 ranges (never uses dangerouslySetInnerHTML). */
export function HighlightText({
  text,
  ranges,
  needles,
}: {
  text: string;
  ranges?: readonly HighlightRange[] | null | undefined;
  needles?: readonly string[] | null | undefined;
}) {
  const segments = useMemo(() => {
    const raw = splitHighlightSegments(text, ranges, needles);
    let offset = 0;
    return raw.map((seg) => {
      const start = offset;
      offset += seg.text.length;
      return { ...seg, key: `${seg.mark ? "m" : "t"}-${start}` };
    });
  }, [text, ranges, needles]);
  return (
    <>
      {segments.map((seg) =>
        seg.mark ? (
          <mark key={seg.key} className="hist-mark">
            {seg.text}
          </mark>
        ) : (
          <Fragment key={seg.key}>{seg.text}</Fragment>
        ),
      )}
    </>
  );
}

// The Host limits agent.archiveBatch to 200 requested agents per command.
const ARCHIVE_BATCH_LIMIT = 200;

function batchIds(raw: string | undefined): Set<string> {
  const ids = new Set<string>();
  if (raw) {
    try {
      const rows: unknown = JSON.parse(raw);
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const id = typeof row === "string" ? row : row?.agentId;
          if (typeof id === "string") ids.add(id);
        }
      }
    } catch {
      // A count alone cannot identify the successful rows of a partial batch.
    }
  }
  return ids;
}

// One selection per mounted list. Parsed IDs survive filters. For keys that
// only the page can resolve, count each newly loaded row once. Resolve the
// actual command in selection order against its own immutable page snapshot.
export function createHistorySelection(selectedKeys: readonly string[]) {
  const checked = new Set(selectedKeys);
  const parsed = new Map<string, string>();
  for (const key of checked) {
    const id = parseSessionIdentifier(key, { allowBareAgentId: false });
    if (id?.kind === "ramulus") parsed.set(key, id.agentId);
  }
  const agent = (entries: HistoryRows, key: string) => {
    const session = entries.get(key)?.session;
    return session?.origin === "ramulus" && session.agentId ? session.agentId : parsed.get(key);
  };
  let identity: object | undefined;
  let length = 0;
  let count = 0;
  return {
    checked,
    count(entries: HistoryRows) {
      if (checked.size === parsed.size) return checked.size;
      if (identity !== entries.keys.identity || length > entries.length) {
        identity = entries.keys.identity;
        length = 0;
        count = parsed.size;
      }
      if (length === 0 && entries.length > checked.size) {
        count = 0;
        for (const key of checked) if (agent(entries, key)) count++;
      } else {
        for (let i = length; i < entries.length; i++) {
          const key = entries.keys.at(i);
          if (key !== undefined && checked.has(key) && !parsed.has(key) && agent(entries, key)) count++;
        }
      }
      length = entries.length;
      return count;
    },
    resolve(entries: HistoryRows) {
      const agents = new Map<string, string>();
      for (const key of checked) {
        const id = agent(entries, key);
        if (id) agents.set(key, id);
      }
      return agents;
    },
  };
}

// HistoryPage restores the pixel offset. A remounted window has lost its
// measured heights, so retain the first visible card and correct its inset
// after that write. Only the exact append-only collection can reuse it.
function useHistoryAnchor(list: RefObject<HTMLUListElement | null>, entries: HistoryRows) {
  const memory = useRef(new WeakMap<object, { index: number; inset: number }>());
  const { keys } = entries;
  const saved = useMemo(() => {
    const anchor = memory.current.get(keys.identity);
    return anchor && { ...anchor };
  }, [keys.identity]);
  const [restored, setRestored] = useState<typeof saved>();
  const pending = saved !== restored ? saved : undefined;
  useLayoutEffect(() => {
    const root = list.current;
    const pane = root?.closest<HTMLElement>(".hist-scroll");
    if (!root || !pane) return;
    const remember = () => {
      const frame = pane.getBoundingClientRect();
      if (!frame.height || !pane.clientHeight) return;
      for (const card of root.children) {
        if (!card.hasAttribute("aria-posinset")) continue;
        const rect = card.getBoundingClientRect();
        if (rect.top >= frame.bottom) break;
        if (rect.bottom <= frame.top || !rect.height) continue;
        const index = Number(card.getAttribute("aria-posinset")) - 1;
        memory.current.set(keys.identity, {
          index,
          inset: ((rect.top - frame.top) * pane.clientHeight) / frame.height,
        });
        return true;
      }
    };
    let frameId = 0;
    if (!pending) {
      const scroll = () => {
        if (!pane.clientHeight) return;
        if (pane.scrollTop <= 0) {
          if (frameId) cancelAnimationFrame(frameId);
          frameId = 0;
          memory.current.delete(keys.identity);
          return;
        }
        // On a large jump the new window may mount after the scroll event.
        if (!remember() && !frameId)
          frameId = requestAnimationFrame(() => {
            frameId = 0;
            remember();
          });
      };
      pane.addEventListener("scroll", scroll, { passive: true });
      return () => {
        pane.removeEventListener("scroll", scroll);
        if (frameId) cancelAnimationFrame(frameId);
      };
    }
    // A gesture takes precedence over restoring an old reading position.
    const release = () => {
      cancelAnimationFrame(frameId);
      setRestored(pending);
    };
    const events = ["pointerdown", "wheel", "keydown"];
    for (const event of events) pane.addEventListener(event, release, { passive: true });
    frameId = requestAnimationFrame(() => {
      const card = root.querySelector<HTMLElement>(`[aria-posinset="${pending.index + 1}"]`);
      const frame = pane.getBoundingClientRect();
      if (frame.height && pane.clientHeight && card) {
        const inset = ((card.getBoundingClientRect().top - frame.top) * pane.clientHeight) / frame.height;
        pane.scrollTop += inset - pending.inset;
      }
      // Keep the target through the native scroll event that moves the window.
      frameId = requestAnimationFrame(() => setRestored(pending));
    });
    return () => {
      cancelAnimationFrame(frameId);
      for (const event of events) pane.removeEventListener(event, release);
    };
  }, [keys, list, pending]);
  return pending && keys.at(pending.index);
}

export function HistoryList({
  entries,
  isSearchMode,
  loading,
  error,
  hasSearchHint,
  loadingMore,
  nextCursor,
  hasAnyFilter,
  onLoadMore,
  actions,
}: {
  entries: HistoryRows;
  isSearchMode: boolean;
  loading: boolean;
  error: string | null;
  hasSearchHint: boolean;
  loadingMore: boolean;
  nextCursor: string | null;
  hasAnyFilter: boolean;
  onLoadMore: () => void;
  actions: HistorySessionActions;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const host = useHostStore();
  const overlays = useOverlays();
  const hostSources = useHostTree((s) => s.hostSources);

  const submittedQuery = useHistoryUi((s) => s.submittedQuery);
  const selectedKey = useHistoryUi((s) => s.selectedKey);
  const selectMode = useHistoryUi((s) => s.selectMode);
  const selectedKeys = useHistoryUi((s) => s.selectedKeys);

  const selectPreview = useHistoryUi((s) => s.selectPreview);
  const toggleSelectedKey = useHistoryUi((s) => s.toggleSelectedKey);
  const setSelectMode = useHistoryUi((s) => s.setSelectMode);
  const clearFilters = useHistoryUi((s) => s.clearFilters);
  const bumpRefresh = useHistoryUi((s) => s.bumpRefresh);

  const [batchBusy, setBatchBusy] = useState(false);

  const hostSourceById = useMemo(() => {
    const map = new Map<string, NonNullable<typeof hostSources>[number]>();
    for (const src of hostSources ?? []) {
      map.set(src.key, src);
      if (src.host?.id) map.set(src.host.id, src);
    }
    return map;
  }, [hostSources]);
  const multiHost = (hostSources?.filter((s) => s.enabled).length ?? 0) > 1;

  const highlightNeedles = useMemo(() => {
    if (!isSearchMode || !submittedQuery.trim()) return [];
    const parsed = parseHistoryQuery(submittedQuery);
    return parsed.terms;
  }, [isSearchMode, submittedQuery]);

  const list = useRef<HTMLUListElement>(null);
  const restoreTarget = useHistoryAnchor(list, entries);
  const selectionIndex = useMemo(() => createHistorySelection(selectedKeys), [selectedKeys]);
  const { checked } = selectionIndex;
  const selectedCount = selectionIndex.count(entries);

  const buildMenuItems = useCallback(
    (session: HistorySessionSummary): MenuItem[] => {
      const exportEntry = foldSubmenu(t("chat.export"), "download", [
        {
          label: t("history.preview.exportMd"),
          icon: "download",
          run: () => void actions.exportSession(session, "markdown"),
        },
        {
          label: t("history.preview.exportJson"),
          icon: "code",
          run: () => void actions.exportSession(session, "json"),
        },
      ]);

      const identity = historyCopyItems(api, session);
      if (session.archived) {
        return [
          {
            label: t("history.preview.restoreAndOpen"),
            icon: "reset",
            run: () => void actions.restoreAndOpen(session),
          },
          {
            label: t("history.preview.openReadOnly"),
            icon: "externalLink",
            run: () => actions.openInWorkbench(session),
          },
          {
            label: t("history.preview.fork"),
            icon: "branch",
            run: () => void actions.forkSession(session),
          },
          {
            label: t("history.preview.copyContext"),
            icon: "copy",
            run: () => void actions.copyContext(session),
          },
          {
            label: t("history.preview.handoff"),
            icon: "agent",
            run: () => void actions.handOff(session),
          },
          { sep: true },
          ...identity,
          ...exportEntry,
        ];
      }

      return [
        {
          label: t("history.preview.openWorkbench"),
          icon: "externalLink",
          run: () => actions.openInWorkbench(session),
        },
        {
          label: t("history.preview.fork"),
          icon: "branch",
          run: () => void actions.forkSession(session),
        },
        {
          label: t("history.preview.copyContext"),
          icon: "copy",
          run: () => void actions.copyContext(session),
        },
        {
          label: t("history.preview.handoff"),
          icon: "agent",
          run: () => void actions.handOff(session),
        },
        { sep: true },
        ...identity,
        ...exportEntry,
        { sep: true },
        {
          label: t("agent.archive"),
          icon: "archive",
          run: () => void actions.archiveSingle(session),
        },
      ];
    },
    [actions, api, t],
  );

  const openContextMenu = useCallback(
    (e: MouseEvent<HTMLElement>, session: HistorySessionSummary, fromPoint: boolean) => {
      e.preventDefault();
      e.stopPropagation();
      overlays.menu(
        e.currentTarget,
        buildMenuItems(session),
        fromPoint ? { point: { x: e.clientX, y: e.clientY } } : { align: "end" },
      );
    },
    [buildMenuItems, overlays],
  );

  const runBatchArchive = useCallback(
    async (archived: boolean) => {
      if (batchBusy || !selectedCount) return;
      const selectedAgents = selectionIndex.resolve(entries);
      setBatchBusy(true);
      try {
        // One Host per receipt. A failed Host must not hide another Host's successes.
        const groups = new Map<string, string[]>();
        for (const id of new Set(selectedAgents.values())) {
          const { scope } = splitHostScope(id);
          const group = groups.get(scope) ?? [];
          group.push(id);
          groups.set(scope, group);
        }
        const succeeded = new Set<string>();
        let blocked = 0;
        let error: string | null = null;
        const selection = useHistoryUi.getState().selectedKeys;
        for (const group of groups.values()) {
          for (let start = 0; start < group.length; start += ARCHIVE_BATCH_LIMIT) {
            // The page clears the selection on scope changes and revocation.
            if (useHistoryUi.getState().selectedKeys !== selection) return;
            const agentIds = group.slice(start, start + ARCHIVE_BATCH_LIMIT);
            const res = await runCommand(host, "agent.archiveBatch", { agentIds, archived }, newCommandId());
            if (useHistoryUi.getState().selectedKeys !== selection) return;
            if (res.error || res.receipt?.status !== "accepted") {
              error ??= res.error ?? t("host.operation.unknown");
              // Keep failed and unsent rows selected. Never replay an unconfirmed command.
              break;
            }
            const result = res.receipt.result;
            const ok = batchIds(result?.succeededIds ?? result?.succeeded);
            const skipped = batchIds(result?.blocked ?? result?.blockedIds);
            const count = Number(result?.succeededCount);
            const skippedCount = Number(result?.blockedCount ?? skipped.size);
            // Some older Hosts only return a success count. Infer the complement
            // only when the receipt identifies every blocked row in this batch.
            const confirmedRemainder =
              skipped.size === skippedCount &&
              count + skipped.size === agentIds.length &&
              agentIds.filter((id) => skipped.has(id)).length === skipped.size;
            for (const id of agentIds) {
              if (skipped.has(id)) blocked++;
              else if (ok.has(id) || confirmedRemainder) succeeded.add(id);
              else error ??= t("host.operation.unknown");
            }
          }
        }
        const summary = blocked
          ? t("history.batchPartial", { ok: succeeded.size, blocked })
          : t("history.batchDone", { ok: succeeded.size });
        overlays.toast(error ? [summary, error].join(" · ") : summary, {
          kind: succeeded.size > 0 && !error ? "ok" : "err",
        });
        if (succeeded.size) {
          useHistoryUi.setState((state) => ({
            selectedKeys: state.selectedKeys.filter((key) => !succeeded.has(selectedAgents.get(key) ?? "")),
          }));
          bumpRefresh();
        }
      } finally {
        setBatchBusy(false);
      }
    },
    [batchBusy, bumpRefresh, entries, host, overlays, selectedCount, selectionIndex, t],
  );

  const showSkeleton = useDelayedPending(loading && entries.length === 0, 150);

  if (error) {
    return (
      <div className="hist-empty-wrap" role="alert">
        <EmptyState
          surface="destination"
          scene="error"
          tone="error"
          title={error}
          actions={
            <button type="button" className="btn primary" onClick={bumpRefresh}>
              {t("common.retry")}
            </button>
          }
        />
      </div>
    );
  }

  if (loading && entries.length === 0) {
    if (!showSkeleton) {
      return <section className="hist-list" aria-busy="true" aria-label={t("history.title")} />;
    }
    return (
      <section className="hist-list" aria-busy="true" aria-label={t("history.title")}>
        {[0, 1, 2].map((idx) => (
          <div key={idx} className="hist-card hist-skeleton" aria-hidden="true">
            <div className="hist-skel-row">
              <span className="hist-skel-tile" />
              <div className="hist-skel-col">
                <span className="hist-skel-line lg" />
                <span className="hist-skel-line sm" />
              </div>
            </div>
            <span className="hist-skel-line md" />
          </div>
        ))}
      </section>
    );
  }

  if (entries.length === 0) {
    return (
      <div className="hist-empty-wrap">
        {hasAnyFilter ? (
          <EmptyState
            surface="destination"
            scene="search"
            title={t("history.noMatchesTitle")}
            {...(hasSearchHint ? {} : { body: t("history.noMatchesBody") })}
            actions={
              <button type="button" className="btn" onClick={clearFilters}>
                <span>{t("history.clearFilters")}</span>
              </button>
            }
          />
        ) : (
          <EmptyState
            surface="destination"
            scene="history"
            title={t("history.emptyTitle")}
            body={t("history.emptyBody")}
            actions={
              api.host.client.listNativeSessions ? (
                <button
                  type="button"
                  className="btn primary"
                  aria-haspopup="dialog"
                  onClick={() => openLocalSessionImportDialog(api)}
                >
                  <Icon name="importData" cls="sm" />
                  <span>{t("history.importLocal.button")}</span>
                </button>
              ) : undefined
            }
          />
        )}
      </div>
    );
  }

  return (
    <div className="hist-list-wrap">
      <ul ref={list} className="hist-list" aria-label={t("history.title")}>
        <MeasuredRows
          parent={list}
          items={entries}
          estimate={128}
          listItems
          target={restoreTarget ?? selectedKey}
          render={({ session, hit }, idx) => {
            const isSelected = selectedKey === session.key;
            const isBatchChecked = checked.has(session.key);
            const batchSelectable = !batchBusy && Boolean(session.agentId);
            const tokStr = formatTokensCompact(session.inputTokens, session.outputTokens);
            const costStr = formatCostUsd(session.costUsd);
            const spaceLabel = [session.projectName, session.workspaceName].filter(Boolean).join(" / ");
            const visibleFiles = session.modifiedFiles.slice(0, 3);
            const extraFileCount = Math.max(0, session.modifiedFiles.length - 3);
            const hostSrc = hostSourceById.get(session.hostId);
            const showStateGlyph = Boolean(session.state && session.state !== "idle");

            const handleCardActivate = () => {
              if (selectMode) {
                if (batchSelectable) toggleSelectedKey(session.key);
                return;
              }
              const firstSnip = hit?.snippets[0];
              selectPreview(session, {
                turnIndex: firstSnip?.turnIndex ?? null,
                itemId: firstSnip?.itemId ?? null,
                query: isSearchMode ? submittedQuery : null,
              });
            };

            return (
              // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard activation lives on the primary .hist-card-open button inside
              <li
                key={session.key}
                className="hist-card"
                aria-posinset={idx + 1}
                aria-setsize={entries.length}
                data-origin={session.origin}
                data-archived={session.archived ? "true" : undefined}
                data-selected={isSelected ? "true" : undefined}
                data-checked={isBatchChecked ? "true" : undefined}
                onClick={(e) => {
                  if ((e.target as HTMLElement | null)?.closest("button, a, input")) return;
                  handleCardActivate();
                }}
                onContextMenu={(e) => openContextMenu(e, session, true)}
              >
                <div className="hist-card-row1">
                  {selectMode ? (
                    // biome-ignore lint/a11y/useSemanticElements: circular selection control matching Ramulus shape language
                    <button
                      type="button"
                      role="checkbox"
                      className={`hist-check${isBatchChecked ? " is-on" : ""}`}
                      aria-checked={isBatchChecked}
                      aria-label={session.title}
                      disabled={!batchSelectable}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (batchSelectable) toggleSelectedKey(session.key);
                      }}
                    >
                      {isBatchChecked ? <Icon name="check" cls="xs" /> : null}
                    </button>
                  ) : null}

                  <span className="dtile hist-tile" aria-hidden="true">
                    <ExecLogo executor={session.executor} />
                    {showStateGlyph && session.state ? (
                      <span className="dbadge">
                        <Glyph state={session.state} label={session.state} />
                      </span>
                    ) : null}
                  </span>

                  <div className="hist-card-head">
                    <div className="hist-title-line">
                      <button
                        type="button"
                        className="hist-card-open"
                        onClick={handleCardActivate}
                        aria-current={isSelected ? "true" : undefined}
                      >
                        <span className="hist-card-title">
                          <HighlightText text={session.title} needles={highlightNeedles} />
                        </span>
                      </button>

                      <div className="hist-badges">
                        {session.archived ? (
                          <span className="tag hist-tag-archived">{t("history.badge.archived")}</span>
                        ) : null}
                        {session.nativeRef ? (
                          <span className="tag hist-tag-linked">{t("history.badge.linkedNative")}</span>
                        ) : null}
                        {session.cachedOffline ? <span className="tag att">{t("history.cachedOffline")}</span> : null}
                        {session.scheduleId ? (
                          <span className="hist-ic-tag" title={t("history.flag.schedule")}>
                            <Icon name="calendarClock" cls="xs" />
                          </span>
                        ) : null}
                        {session.forkOf ? (
                          <span className="hist-ic-tag" title={t("history.flag.fork")}>
                            <Icon name="branch" cls="xs" />
                          </span>
                        ) : null}
                        {hit && hit.matchCount > 0 ? (
                          <span className="tag ok num hist-match-badge">
                            {t("history.matchCount", { n: hit.matchCount })}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="hist-meta">
                      <span className="hist-meta-space ell" title={session.workspacePath ?? spaceLabel}>
                        {spaceLabel}
                        {session.branch ? (
                          <>
                            <span className="hist-dot" aria-hidden="true">
                              ·
                            </span>
                            <span className="mono">{session.branch}</span>
                          </>
                        ) : null}
                      </span>

                      {multiHost || (hostSrc && !hostSrc.local) ? (
                        <HostChip source={hostSrc} fallbackName={session.hostName} showLocal={multiHost} />
                      ) : null}

                      <time className="num hist-meta-item" title={formatExactTimestamp(session.updatedAt, locale)}>
                        {formatRelativeTime(session.updatedAt, t)}
                      </time>

                      <span className="num hist-meta-item">{t("history.turns", { n: session.turnCount })}</span>

                      {tokStr ? <span className="num hist-meta-item">{tokStr}</span> : null}
                      {costStr ? <span className="num hist-meta-item">{costStr}</span> : null}
                    </div>
                  </div>

                  <div className="hist-card-acts">
                    <button
                      type="button"
                      className="ibtn sm hist-more-btn"
                      aria-label={t("mob.moreActions")}
                      onClick={(e) => openContextMenu(e, session, false)}
                    >
                      <Icon name="more" cls="sm" />
                    </button>
                  </div>
                </div>

                {visibleFiles.length > 0 ? (
                  <div className="hist-files">
                    {visibleFiles.map((f) => (
                      <span key={f} className="hist-file-chip mono" title={f}>
                        <Icon name="file" cls="xs" />
                        <span className="ell">{fileBasename(f)}</span>
                      </span>
                    ))}
                    {extraFileCount > 0 ? <span className="hist-file-more num">+{extraFileCount}</span> : null}
                  </div>
                ) : null}

                {(() => {
                  const bodySnippets = hit ? hit.snippets.filter((sn) => sn.field !== "title").slice(0, 3) : [];
                  if (bodySnippets.length > 0) {
                    const seen = new Map<string, number>();
                    return (
                      <div className="hist-snippets">
                        {bodySnippets.map((sn) => {
                          const base = `${sn.itemId ?? sn.field}:${sn.turnIndex ?? ""}:${sn.contextLabel ?? ""}:${sn.text}`;
                          const occ = (seen.get(base) ?? 0) + 1;
                          seen.set(base, occ);
                          return (
                            <button
                              key={`${base}#${occ}`}
                              type="button"
                              className="hist-snippet"
                              onClick={(e) => {
                                e.stopPropagation();
                                selectPreview(session, {
                                  turnIndex: sn.turnIndex,
                                  itemId: sn.itemId,
                                  query: submittedQuery,
                                });
                              }}
                            >
                              <span className="hist-snippet-meta">
                                {sn.turnIndex != null ? (
                                  <span className="hist-turn-pill num">#T{sn.turnIndex}</span>
                                ) : null}
                                <span className="hist-field-pill">{t(HISTORY_FIELD_LABELS[sn.field])}</span>
                                {sn.contextLabel ? (
                                  <span className="hist-ctx-lbl mono ell">{fileBasename(sn.contextLabel)}</span>
                                ) : null}
                              </span>
                              <span className="hist-snippet-text">
                                <HighlightText text={sn.text} ranges={sn.highlights} />
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  }
                  return session.preview ? <p className="hist-preview-line clamp2">{session.preview}</p> : null;
                })()}
              </li>
            );
          }}
        />
      </ul>

      {nextCursor ? (
        <div className="hist-load-more">
          <LoadMoreButton
            pending={loadingMore}
            disabled={loading}
            icon="down"
            label={t("history.loadMore")}
            onClick={onLoadMore}
          />
        </div>
      ) : null}

      {selectMode ? (
        <section className="hist-batch-bar" aria-label={t("history.selectedCount", { n: selectedCount })}>
          <span className="hist-batch-count num">{t("history.selectedCount", { n: selectedCount })}</span>
          <div className="hist-batch-acts">
            <button
              type="button"
              className="btn sm"
              disabled={batchBusy || selectedCount === 0}
              onClick={() => void runBatchArchive(true)}
            >
              <Icon name="archive" cls="xs" />
              <span>{t("history.batchArchive")}</span>
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={batchBusy || selectedCount === 0}
              onClick={() => void runBatchArchive(false)}
            >
              <Icon name="reset" cls="xs" />
              <span>{t("history.batchRestore")}</span>
            </button>
            <button type="button" className="btn sm ghost" onClick={() => setSelectMode(false)}>
              {t("history.selectDone")}
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
