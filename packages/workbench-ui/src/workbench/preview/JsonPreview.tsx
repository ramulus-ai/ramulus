// Virtualized interactive JSON tree explorer with cancellable search, match jumping,
// inline collapsed summaries, JSONPath inspector bar, full keyboard navigation and copy path/value.
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type CSSProperties,
  memo,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import { writeClipboardText } from "../actions.tsx";
import { getFileSession } from "../model/file-sessions.ts";
import { useStreamHidden } from "../use-now.ts";
import { observeNonZeroElementRect, PreviewPager } from "./Controls.tsx";
import { PreviewHeaderControls, usePreviewHeaderMenu } from "./header-slot.tsx";
import { type JsonKeySource, jsonKeySource } from "./json-keys.ts";
import { type JsonValidation, jsonNodeClipboardText, validateJson } from "./json-model.ts";
import {
  browseJson,
  collapsedSummary,
  type FlatJsonRow,
  indexJsonPage,
  indexJsonSearch,
  type JsonBrowse,
  type JsonPage,
  type JsonRowView,
  MAX_FLAT_ROWS,
  MAX_TREE_DEPTH,
  SEARCH_PAGE_SIZE,
  searchJson,
} from "./json-tree.ts";
import { JSON_INLINE_LENGTH, type JsonTextMatch, jsonStringExcerpt, jsonStringPage } from "./json-tree-text.ts";
import { PreviewFileContext, usePreviewPosition, usePreviewRowAnchor } from "./preview-position.ts";

const VIRTUALIZE_THRESHOLD = 60;
const TREE_TOP_PADDING = 8;
// Fixed-height blocks keep the virtualizer's measurement table small even
// when a single disclosure adds 100,000 siblings. React keys stay per row.
const ROWS_PER_BLOCK = 16;
const DEFAULT_VIRTUAL_RECT = { width: 960, height: 720 };

// Keep the guides and content aligned even in a narrow split pane.
function treeInset(level: number, offset: number) {
  return `calc(${offset}px + ${level} * min(18px, var(--json-indent, 2%)))`;
}
const GUIDE_OFFSETS = Array.from({ length: 10 }, (_, level) => treeInset(level, 13));

function CollapsedJson({ row, source }: { row: FlatJsonRow; source: JsonKeySource }) {
  const summary = useMemo(() => collapsedSummary(row.value, row.keys, source), [row.value, row.keys, source]);
  const [resolved, setResolved] = useState<{ summary: typeof summary; value: { count: number; text: string } }>();
  const hidden = useStreamHidden(typeof summary === "function");
  useEffect(() => {
    if (hidden || typeof summary !== "function") return;
    const controller = new AbortController();
    void summary(controller.signal).then((value) => {
      if (value && !controller.signal.aborted) setResolved({ summary, value });
    });
    return () => controller.abort();
  }, [hidden, summary]);
  const details = typeof summary !== "function" ? summary : resolved?.summary === summary ? resolved.value : undefined;
  const collapsedPreview = details?.text ?? "…";
  const childCount = details?.count ?? (row.kind === "object" && !row.keys ? "…" : row.childCount);
  return (
    <>
      <span className="json-type-pill num">{row.kind === "array" ? `[${childCount}]` : `{${childCount}}`}</span>
      <span className="json-preview ell">{collapsedPreview}</span>
    </>
  );
}

function JsonStringReader({
  value,
  match,
  copy,
}: {
  value: string;
  match: JsonTextMatch | undefined;
  copy: (value: string) => void;
}) {
  const t = useT();
  const [requested, setRequested] = useState<number>();
  const chunk = useMemo(() => jsonStringPage(value, match, requested), [value, match, requested]);
  const { page, pages, before, hit, after } = chunk;
  const content = useRef<HTMLPreElement>(null);
  const marker = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const node = content.current;
    if (!node) return;
    node.scrollTop = chunk.hit && marker.current ? Math.max(0, marker.current.offsetTop - node.clientHeight / 3) : 0;
  }, [chunk]);

  return (
    <div className="json-reader" data-paged={pages > 1 || undefined}>
      <pre
        className="json-reader-text"
        ref={content}
        data-dialog-autofocus=""
        // biome-ignore lint/a11y/noNoninteractiveTabindex: focus the scrollable value for keyboard reading and page navigation
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          setRequested(Math.min(pages, Math.max(1, page + (e.key === "ArrowLeft" ? -1 : 1))));
        }}
      >
        {before}
        {hit && <mark ref={marker}>{hit}</mark>}
        {after}
      </pre>
      <div className="json-reader-controls">
        {pages > 1 && <PreviewPager page={page} pages={pages} onChange={setRequested} />}
        <button type="button" className="btn sm" onClick={() => copy(value)}>
          <Icon name="copy" cls="xs" />
          {t("common.copy")}
        </button>
      </div>
    </div>
  );
}

const JsonTreeRow = memo(function JsonTreeRow({
  id,
  rows,
  source,
  index,
  selected,
  isActiveMatch,
  onSelect,
  onToggle,
  onCopyPath,
  onCopyValue,
  onInspect,
  onSendNode,
}: {
  id: string;
  rows: JsonRowView;
  source: JsonKeySource;
  index: number;
  selected: boolean;
  isActiveMatch: boolean;
  onSelect: (path: string) => void;
  onToggle: (path: string, currentlyExpanded: boolean) => void;
  onCopyPath: (path: string) => void;
  onCopyValue: (val: unknown) => void;
  onInspect: (row: FlatJsonRow) => void;
  onSendNode?: ((path: string, val: unknown, anchor: HTMLElement) => void) | undefined;
}) {
  const t = useT();
  const row = useMemo(() => rows.at(index), [rows, index]);
  if (!row) return null;
  const visualDepth = Math.min(row.depth, GUIDE_OFFSETS.length);

  const copyActions = (
    <span className="json-acts">
      {onSendNode ? (
        <button
          type="button"
          className="btn xs ghost"
          title={t("sel.sendNodeToAgent")}
          aria-label={t("sel.sendNodeToAgent")}
          onClick={(e) => {
            e.stopPropagation();
            onSendNode(row.path, row.value, e.currentTarget);
          }}
        >
          <Icon name="agent" cls="xs" />
        </button>
      ) : null}
      <button
        type="button"
        className="btn xs ghost"
        onClick={(e) => {
          e.stopPropagation();
          onCopyPath(row.path);
        }}
      >
        {t("preview.copyKeyPath")}
      </button>
      <button
        type="button"
        className="btn xs ghost"
        onClick={(e) => {
          e.stopPropagation();
          onCopyValue(row.value);
        }}
      >
        {t("common.copy")}
      </button>
    </span>
  );

  const primitiveDisplay = !row.isContainer
    ? typeof row.value === "string"
      ? jsonStringExcerpt(row.value, row.valueMatch)
      : String(row.value)
    : "";

  return (
    // biome-ignore lint/a11y/useFocusableInteractive: tree container manages roving keyboard focus
    // biome-ignore lint/a11y/useKeyWithClickEvents: parent role="tree" handles keyboard navigation
    <div
      id={id}
      className="json-row"
      role="treeitem"
      aria-level={row.depth + 1}
      aria-selected={selected}
      aria-expanded={row.isContainer ? row.expanded : undefined}
      data-selected={selected ? "true" : undefined}
      data-match={isActiveMatch ? "active" : row.directMatch ? "hit" : undefined}
      style={{ paddingLeft: treeInset(visualDepth, 6) }}
      onFocus={() => onSelect(row.path)}
      onClick={() => onSelect(row.path)}
    >
      {GUIDE_OFFSETS.slice(0, visualDepth).map((left) => (
        <span key={left} className="json-guide" style={{ left }} aria-hidden="true" />
      ))}

      {row.isContainer ? (
        <button
          type="button"
          className="json-toggle-btn"
          aria-expanded={row.expanded}
          onClick={(e) => {
            e.stopPropagation();
            onSelect(row.path);
            onToggle(row.path, row.expanded);
          }}
        >
          <span className="json-tw" data-open={String(row.expanded)}>
            <Icon name="chev" cls="xs" />
          </span>
          {row.label !== null ? (
            <span className={typeof row.label === "number" ? "json-idx num" : "json-key"} title={String(row.label)}>
              {typeof row.label === "number" ? `[${row.label}]` : `${row.label}:`}
            </span>
          ) : (
            <span className="json-root-lbl">$</span>
          )}
          {row.expanded ? (
            <span className="json-type-pill num">
              {row.kind === "array" ? `[${row.childCount}]` : `{${row.keys?.length ?? "…"}}`}
            </span>
          ) : (
            <CollapsedJson row={row} source={source} />
          )}
        </button>
      ) : (
        <div className="json-leaf-main">
          <span className="json-tw sp" aria-hidden="true" />
          {row.label !== null ? (
            <span className={typeof row.label === "number" ? "json-idx num" : "json-key"} title={String(row.label)}>
              {typeof row.label === "number" ? `[${row.label}]` : `${row.label}:`}
            </span>
          ) : null}
          <span className={`json-val json-${row.kind} ell`} title={primitiveDisplay}>
            {primitiveDisplay}
          </span>
        </div>
      )}
      {typeof row.value === "string" && row.value.length > JSON_INLINE_LENGTH ? (
        <button
          type="button"
          className="ibtn xs"
          aria-label={t("tree.showMore")}
          title={t("tree.showMore")}
          aria-haspopup="dialog"
          onClick={() => onInspect(row)}
        >
          <Icon name="expandPreview" cls="xs" />
        </button>
      ) : null}
      {copyActions}
    </div>
  );
});

export default function JsonPreview({
  text,
  validation,
  onJumpToLine,
  onSendNode,
}: ({ text: string; validation?: never } | { text?: never; validation: JsonValidation }) & {
  onJumpToLine?: ((line: number) => void) | undefined;
  onSendNode?: ((jsonPath: string, value: unknown, anchor: HTMLElement) => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const coarse = useDeviceEnvironment().input.primaryPointer === "coarse";
  const rowHeight = coarse ? 44 : 28;
  const scrollRef = useRef<HTMLDivElement>(null);
  const treeId = useId();
  const [query, setQuery] = useState("");
  const hidden = useStreamHidden();
  const [expandDepth, setExpandDepth] = useState(2);
  const [overrides, setOverrides] = useState<Map<string, boolean>>(() => new Map());
  const [selectedPath, setSelectedPath] = useState<string>("$");
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const lastJump = useRef<{ page: JsonPage; cursor: number } | null>(null);
  const [matchCursor, setMatchCursor] = useState(0);

  const parsed = useMemo(() => validation ?? validateJson(text), [validation, text]);
  const file = useContext(PreviewFileContext);
  // FileView validates this same draft and shares the parse with its editor.
  // Use the text only when it belongs to the current file revision.
  const session = file && validation ? getFileSession(file.ws, file.path) : undefined;
  const sourceText = text ?? (session && session.diskVersion === file?.version ? session.draftText : undefined);
  const source = useMemo(() => jsonKeySource(parsed.valid ? parsed.value : null, sourceText), [parsed, sourceText]);
  const needle = useMemo(() => query.trim().toLowerCase(), [query]);
  const [result, setResult] = useState<{
    parsed: JsonValidation;
    needle: string;
    search: NonNullable<Awaited<ReturnType<typeof searchJson>>>;
    page: JsonPage;
    pageNumber: number;
  }>();
  const active = result?.parsed === parsed && result.needle === needle ? result : undefined;
  const pageNumber = Math.floor(matchCursor / SEARCH_PAGE_SIZE);
  const pending = !!needle && (!active || active.pageNumber !== pageNumber);
  const total = active?.search.count ?? 0;
  const cursor = matchCursor % SEARCH_PAGE_SIZE;
  const initial = useMemo<JsonBrowse>(
    () =>
      parsed.valid
        ? browseJson(parsed.value, expandDepth, overrides, source)
        : indexJsonPage({ rows: [], matchIndices: [], truncated: false }),
    [parsed, expandDepth, overrides, source],
  );
  const [settled, setSettled] = useState<{ initial: JsonBrowse; view: JsonRowView }>();
  const browsing = !!initial.finish && settled?.initial !== initial;
  const previousBrowse = useRef<{ parsed: JsonValidation; view: JsonRowView } | null>(null);
  const prior = previousBrowse.current;
  // Keep the scrolled window mounted until the new prefix reaches it.
  const browse =
    settled?.initial === initial
      ? settled.view
      : browsing &&
          prior?.parsed === parsed &&
          (initial.length < prior.view.length || initial.indexOfPath(selectedPath) === undefined)
        ? prior.view
        : initial;
  useLayoutEffect(() => {
    if (!browsing) previousBrowse.current = { parsed, view: browse };
  }, [browse, browsing, parsed]);
  useEffect(() => {
    if (!initial.finish) {
      setSettled(undefined);
      return;
    }
    if (!browsing || hidden || needle) return;
    const controller = new AbortController();
    const { signal } = controller;
    void initial.finish(signal).then((view) => {
      if (view && !signal.aborted) setSettled({ initial, view });
    });
    return () => controller.abort();
  }, [browsing, hidden, initial, needle]);
  const page = active?.page;
  const searchView = useMemo(() => (page ? indexJsonSearch(page, collapsed) : null), [page, collapsed]);
  const rows = searchView?.rows ?? browse;
  const browseAnchor = useRef<{ parsed: typeof parsed; path: string; top: number; left: number } | null>(null);
  useEffect(() => {
    if (!parsed.valid || !needle) {
      setResult(undefined);
      return;
    }
    if (hidden || active) return;
    const controller = new AbortController();
    const { signal } = controller;
    void searchJson(parsed.value, needle, signal, undefined, source).then((search) => {
      if (search && !signal.aborted) setResult({ parsed, needle, search, page: search.page, pageNumber: 0 });
    });
    return () => controller.abort();
  }, [active, hidden, needle, parsed, source]);
  useEffect(() => {
    if (!active || hidden || active.pageNumber === pageNumber) return;
    const controller = new AbortController();
    const { signal } = controller;
    void active.search.readPage(pageNumber, signal).then((page) => {
      if (page && !signal.aborted) setResult({ ...active, page, pageNumber });
    });
    return () => controller.abort();
  }, [active, hidden, pageNumber]);

  const selectedIndex = useMemo(() => rows.indexOfPath(selectedPath) ?? 0, [rows, selectedPath]);
  const selectedRow = rows.at(selectedIndex);

  const [previous, setPrevious] = useState({ needle, parsed });
  if (previous.needle !== needle || previous.parsed !== parsed) {
    setPrevious({ needle, parsed });
    if (collapsed.size) setCollapsed(new Set());
    if (matchCursor !== 0) setMatchCursor(0);
  }

  const shouldVirtualize = rows.length > VIRTUALIZE_THRESHOLD;
  const saved = usePreviewPosition(scrollRef, {
    ready: parsed.valid,
    deferRestore: browsing && expandDepth === 2 && overrides.size === 0,
    remember: !needle && expandDepth === 2 && overrides.size === 0,
  });
  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? Math.ceil(rows.length / ROWS_PER_BLOCK) : 0,
    getScrollElement: () => scrollRef.current,
    initialOffset: () => scrollRef.current?.scrollTop ?? saved?.top ?? 0,
    estimateSize: () => rowHeight * ROWS_PER_BLOCK,
    paddingStart: TREE_TOP_PADDING,
    overscan: 1,
    initialRect: DEFAULT_VIRTUAL_RECT,
    observeElementRect: observeNonZeroElementRect,
    enabled: shouldVirtualize,
  });

  usePreviewRowAnchor(scrollRef, virtualizer, rowHeight, TREE_TOP_PADDING);

  const scrollToRowIndex = useCallback(
    (index: number) => {
      if (index < 0 || index >= rows.length) return;
      if (shouldVirtualize) {
        const tree = scrollRef.current;
        if (!tree) return;
        const top = TREE_TOP_PADDING + index * rowHeight;
        const bottom = top + rowHeight;
        const height = tree.clientHeight || DEFAULT_VIRTUAL_RECT.height;
        if (top < tree.scrollTop) virtualizer.scrollToOffset(top);
        else if (bottom > tree.scrollTop + height) virtualizer.scrollToOffset(bottom - height);
      } else {
        scrollRef.current?.ownerDocument.getElementById(`${treeId}-${index}`)?.scrollIntoView?.({ block: "nearest" });
      }
    },
    [rowHeight, rows.length, shouldVirtualize, treeId, virtualizer],
  );

  useLayoutEffect(() => {
    if (browseAnchor.current && browseAnchor.current.parsed !== parsed) browseAnchor.current = null;
    if (needle || !browseAnchor.current) return;
    const anchor = browseAnchor.current;
    browseAnchor.current = null;
    setSelectedPath(anchor.path);
    if (scrollRef.current) {
      scrollRef.current.scrollTop = anchor.top;
      scrollRef.current.scrollLeft = anchor.left;
    }
  }, [needle, parsed]);

  const match = pending ? undefined : page?.matchIndices[cursor];
  const activeMatchRowIdx = match === undefined ? -1 : (searchView?.visibleIndex(match) ?? -1);
  const stepMatch = (dir: -1 | 1) => {
    if (!total || pending) return;
    if (total === 1) {
      if (activeMatchRowIdx < 0 && match !== undefined && searchView) {
        lastJump.current = null;
        setCollapsed(searchView.reveal(match));
        return;
      }
      const row = rows.at(activeMatchRowIdx);
      if (row) setSelectedPath(row.path);
      scrollToRowIndex(activeMatchRowIdx);
      return;
    }
    setMatchCursor((matchCursor + dir + total) % total);
  };

  useLayoutEffect(() => {
    if (!page) lastJump.current = null;
    if (hidden || !page || !searchView || match === undefined) return;
    // Only a jump should open ancestors or move focus. Folding another
    // branch may change this match's row number without moving the cursor.
    if (lastJump.current?.page === page && lastJump.current.cursor === cursor) return;
    if (activeMatchRowIdx < 0) {
      setCollapsed(searchView.reveal(match));
      return;
    }
    const row = rows.at(activeMatchRowIdx);
    if (!row) return;
    lastJump.current = { page, cursor };
    setSelectedPath(row.path);
    scrollToRowIndex(activeMatchRowIdx);
  }, [activeMatchRowIdx, cursor, hidden, match, page, rows, scrollToRowIndex, searchView]);

  // Keep a visible search hit in view when its pane shrinks. Do not pull
  // readers back to a match they have already scrolled away from.
  useLayoutEffect(() => {
    const tree = scrollRef.current;
    if (
      hidden ||
      activeMatchRowIdx < 0 ||
      selectedIndex !== activeMatchRowIdx ||
      !tree ||
      typeof ResizeObserver === "undefined"
    )
      return;
    let height = 0;
    const observer = new ResizeObserver(() => {
      const previous = height;
      height = tree.clientHeight;
      if (!height || height >= previous) return;
      const hit = tree.ownerDocument.getElementById(`${treeId}-${activeMatchRowIdx}`);
      if (!hit) return;
      const bottom = hit.getBoundingClientRect().bottom - tree.getBoundingClientRect().top - tree.clientTop;
      if (bottom > height && bottom <= previous) tree.scrollTop += Math.ceil(bottom - height);
    });
    observer.observe(tree);
    return () => observer.disconnect();
  }, [activeMatchRowIdx, hidden, selectedIndex, treeId]);

  const handleToggle = useCallback(
    (path: string, currentlyExpanded: boolean) => {
      if (needle) {
        setCollapsed((prev) => {
          const next = new Set(prev);
          if (currentlyExpanded) next.add(path);
          else next.delete(path);
          return next;
        });
        return;
      }
      setOverrides((prev) => {
        const next = new Map(prev);
        next.set(path, !(prev.get(path) ?? currentlyExpanded));
        return next;
      });
    },
    [needle],
  );

  const copyText = useCallback(
    (value: string, label: string) => {
      void writeClipboardText(value).then((ok) => {
        api.overlays.toast(ok ? label : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
      });
    },
    [api.overlays, t],
  );

  const handleCopyPath = useCallback((p: string) => copyText(p, t("preview.jsonPathCopied")), [copyText, t]);
  const handleCopyValue = useCallback(
    (value: unknown) => {
      try {
        copyText(jsonNodeClipboardText(value), t("preview.copied"));
      } catch {
        api.overlays.toast(t("common.copyFailed"), { kind: "err" });
      }
    },
    [api.overlays, copyText, t],
  );

  const handleInspect = useCallback(
    (row: FlatJsonRow) => {
      const { value, valueMatch } = row;
      if (typeof value !== "string" || value.length <= JSON_INLINE_LENGTH) return;
      api.overlays.dialog(() => <JsonStringReader value={value} match={valueMatch} copy={handleCopyValue} />, {
        title: t("file.preview"),
        sub: <code className="json-reader-path ell">{row.path}</code>,
        cls: "wide",
      });
    },
    [api.overlays, handleCopyValue, t],
  );

  const buildJsonMenu = (): MenuItem[] => [
    {
      label: t("preview.expandAll"),
      icon: "plus",
      run: () => {
        startTransition(() => {
          if (needle) return setCollapsed(new Set());
          setExpandDepth(MAX_TREE_DEPTH);
          setOverrides(new Map());
        });
      },
    },
    {
      label: t("preview.collapseAll"),
      icon: "collapseAll",
      run: () => {
        startTransition(() => {
          if (needle) {
            setSelectedPath("$");
            setCollapsed(new Set(["$"]));
            return;
          }
          setExpandDepth(1);
          setOverrides(new Map());
        });
      },
    },
    ...(selectedRow
      ? [
          { sep: true as const },
          {
            label: t("preview.copyKeyPath"),
            sub: selectedRow.path,
            icon: "copyPath" as const,
            run: () => handleCopyPath(selectedRow.path),
          },
          {
            label: t("common.copy"),
            icon: "copy" as const,
            run: () => handleCopyValue(selectedRow.value),
          },
        ]
      : []),
  ];

  usePreviewHeaderMenu("json", parsed.valid ? buildJsonMenu : null);

  if (!parsed.valid) {
    return (
      <div className="preview-body">
        <div className="empty preview-status" role="status">
          <h3>{t("preview.jsonInvalid")}</h3>
          <p className="mono">{parsed.error}</p>
          {parsed.line && onJumpToLine ? (
            <div className="acts">
              <button type="button" className="btn sm" onClick={() => onJumpToLine(parsed.line as number)}>
                {t("editor.jumpToError", { line: parsed.line })}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  // Keep the focused disclosure mounted when the tree crosses the threshold.
  const visibleRows = shouldVirtualize
    ? virtualizer.getVirtualItems().flatMap((block) => {
        const first = block.index * ROWS_PER_BLOCK;
        return Array.from({ length: Math.min(ROWS_PER_BLOCK, rows.length - first) }, (_, offset) => ({
          index: first + offset,
          start: block.start - TREE_TOP_PADDING + offset * rowHeight,
        }));
      })
    : Array.from({ length: rows.length }, (_, index) => ({ index, start: 0 }));
  const activeId =
    selectedRow && visibleRows.some(({ index }) => index === selectedIndex) ? `${treeId}-${selectedIndex}` : undefined;
  return (
    <div className="preview-body json-viewer">
      <PreviewHeaderControls standaloneMenu={buildJsonMenu}>
        <label className="preview-search-box is-inline json-filter" title={t("preview.jsonFilter")}>
          <Icon name="search" cls="sm" />
          <span className="json-filter-field">
            <input
              value={query}
              placeholder={t("preview.jsonFilter")}
              aria-label={t("preview.jsonFilter")}
              onChange={(e) => {
                const tree = scrollRef.current;
                if (!needle && e.target.value.trim() && tree) {
                  browseAnchor.current = { parsed, path: selectedPath, top: tree.scrollTop, left: tree.scrollLeft };
                }
                setQuery(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !pending && total) {
                  e.preventDefault();
                  stepMatch(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape" && query) {
                  setQuery("");
                }
              }}
            />
            <span aria-hidden="true">{t("preview.find")}</span>
          </span>
          {query ? (
            <button type="button" className="ibtn xs" aria-label={t("common.clear")} onClick={() => setQuery("")}>
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </label>
        {needle ? (
          <div className="preview-inline-pager">
            <span className="preview-meta num">
              {pending ? "…" : t("preview.jsonMatches", { current: total ? matchCursor + 1 : 0, total })}
            </span>
            <button
              type="button"
              className="ibtn sm"
              disabled={pending || total <= 1}
              aria-label={t("preview.findPrevious")}
              onClick={() => stepMatch(-1)}
            >
              <Icon name="chev" cls="sm preview-prev" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              disabled={pending || total <= 1}
              aria-label={t("preview.findNext")}
              onClick={() => stepMatch(1)}
            >
              <Icon name="chev" cls="sm" />
            </button>
          </div>
        ) : null}
      </PreviewHeaderControls>

      <div
        ref={scrollRef}
        className="preview-scroll preview-json"
        data-coarse={coarse || undefined}
        style={{ "--preview-row-height": `${rowHeight}px`, paddingTop: TREE_TOP_PADDING } as CSSProperties}
        role="tree"
        aria-activedescendant={activeId}
        aria-busy={pending || (!needle && browsing) || undefined}
        tabIndex={0}
        aria-label={t("preview.tree")}
        onKeyDown={(e) => {
          if (!selectedRow || e.defaultPrevented || e.nativeEvent.isComposing) return;
          if (e.target !== e.currentTarget) {
            // Let each nested button handle its own native Enter/Space activation.
            if (!e.key.startsWith("Arrow")) return;
            e.currentTarget.focus({ preventScroll: true });
          }
          const row = selectedRow;
          const index = selectedIndex;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            const nextIdx = Math.min(rows.length - 1, index + 1);
            const nextRow = rows.at(nextIdx);
            if (nextRow) {
              setSelectedPath(nextRow.path);
              scrollToRowIndex(nextIdx);
            }
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            const prevIdx = Math.max(0, index - 1);
            const prevRow = rows.at(prevIdx);
            if (prevRow) {
              setSelectedPath(prevRow.path);
              scrollToRowIndex(prevIdx);
            }
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            const nextRow = rows.at(index + 1);
            if (row.isContainer && !row.expanded) {
              handleToggle(row.path, false);
            } else if (nextRow && nextRow.parentPath === row.path) {
              setSelectedPath(nextRow.path);
              scrollToRowIndex(index + 1);
            }
          } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            if (row.isContainer && row.expanded) {
              handleToggle(row.path, true);
            } else if (row.parentPath) {
              const parentIndex = rows.indexOfPath(row.parentPath);
              if (parentIndex !== undefined) {
                setSelectedPath(row.parentPath);
                scrollToRowIndex(parentIndex);
              }
            }
          } else if ((e.key === "Enter" || e.key === " ") && row.isContainer) {
            e.preventDefault();
            handleToggle(row.path, row.expanded);
          } else if (e.key === "Enter" && typeof row.value === "string" && row.value.length > JSON_INLINE_LENGTH) {
            e.preventDefault();
            handleInspect(row);
          }
        }}
      >
        {rows.length === 0 ? (
          <div className="empty-note">
            {pending || (!needle && browsing) ? t("common.loading") : t("preview.jsonEmpty")}
          </div>
        ) : (
          <div
            className={shouldVirtualize ? "json-virt-canvas" : undefined}
            style={shouldVirtualize ? { height: rows.length * rowHeight } : undefined}
          >
            {visibleRows.map(({ index, start }) => {
              if (index >= rows.length) return null;
              return (
                <div
                  key={page ? rows.itemKey(index) : (rows.at(index)?.path ?? index)}
                  className={shouldVirtualize ? "json-virt-item" : undefined}
                  style={shouldVirtualize ? { transform: `translateY(${start}px)` } : undefined}
                >
                  <JsonTreeRow
                    id={`${treeId}-${index}`}
                    rows={rows}
                    source={source}
                    index={index}
                    selected={index === selectedIndex}
                    isActiveMatch={index === activeMatchRowIdx}
                    onSelect={setSelectedPath}
                    onToggle={handleToggle}
                    onCopyPath={handleCopyPath}
                    onCopyValue={handleCopyValue}
                    onInspect={handleInspect}
                    onSendNode={onSendNode}
                  />
                </div>
              );
            })}
          </div>
        )}
        {rows.truncated ? (
          <div className="json-row preview-meta">{t("preview.jsonMoreItems", { n: MAX_FLAT_ROWS })}</div>
        ) : null}
      </div>
    </div>
  );
}
