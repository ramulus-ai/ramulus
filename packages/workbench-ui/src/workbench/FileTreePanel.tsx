import type { FileEntry } from "@ramulus/core";
import {
  type CSSProperties,
  memo,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type T, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { useWorkspaceFiles } from "../model/workspace-files.ts";
import { useFormTier, useShell, useStageSplitCapability } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { TAB_DRAG_TYPE, treeKeyDown } from "../shell/TreeRow.tsx";
import { useTouchDragLongPress } from "../shell/touch-drag.ts";
import type { DestId } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { PullToRefresh } from "../ui/PullToRefresh.tsx";
import { useReloadFeedback } from "../ui/ReloadButton.tsx";
import { FilePanelHeader } from "./FilePanelHeader.tsx";
import {
  type DirState,
  FileTreeLabel,
  type FlatFileTreeItem,
  flattenFileTree,
  MAX_VISUAL_DEPTH,
  TreeGuides,
  treeItemKey,
} from "./FileTreeLabel.tsx";
import { InspectorLoading } from "./InspectorLoading.tsx";
import { InspectorTreeRows } from "./InspectorTreeRows.tsx";
import { HOVER_PREFETCH_DELAY_MS, prefetchWorkspaceFile } from "./model/file-preload.ts";
import { parentDirOf } from "./model/file-sessions.ts";
import { fileMentionToken } from "./model/mentions.ts";
import { FileActions, workspaceFileSource } from "./rich/FileActions.tsx";
import { captureClosingFolder, useFileTreeMotion } from "./use-file-tree-motion.ts";
import { useSidebarScroll } from "./use-sidebar-scroll.ts";
// Keep the tree (and the mounted rows) intact when a revalidation changes nothing.
export function applyListing(
  dirs: Record<string, DirState>,
  path: string,
  entries: FileEntry[],
): Record<string, DirState> {
  const current = dirs[path];
  if (current?.status === "ready" && !current.refreshError) {
    if (current.entries === entries) return dirs;
    if (
      current.entries.length === entries.length &&
      entries.every((entry, index) => {
        const old = current.entries[index];
        return (
          old?.path === entry.path && old.kind === entry.kind && old.name === entry.name && old.size === entry.size
        );
      })
    )
      return dirs;
  }
  return { ...dirs, [path]: { status: "ready", entries } };
}

export type GitFileStatus = "A" | "M" | "D" | "T" | "U";

// The key provider resolves a tab only on open or drag. It may be an opaque,
// session-local reference rather than a personal workspace file key.
export function useFileNavigation(tabKey: (path: string) => string, overlay: boolean, openDest: DestId = "workbench") {
  const api = useShell();
  const t = useT();
  const splitCap = useStageSplitCapability();
  const openFileTab = useCallback(
    (path: string, split?: "right" | "down" | "up", force = false) => {
      api.openTab(tabKey(path), {
        dest: openDest,
        ...(split ? { split } : { beside: force ? { force: true } : true }),
      });
      if (overlay) {
        api.setRight(false);
        requestAnimationFrame(() =>
          (
            document.querySelector<HTMLElement>('.topbar [data-act="toggle-right"]') ??
            document.querySelector<HTMLElement>('.mob-top [data-act="toggle-right"]')
          )?.focus(),
        );
      }
    },
    [api, openDest, overlay, tabKey],
  );

  const openItems = useCallback(
    (entry: FileEntry): MenuItem[] => {
      if (entry.kind === "dir") return [];
      return [
        { label: t("files.open"), icon: "file", run: () => openFileTab(entry.path) },
        ...(splitCap.mode !== "single"
          ? [
              {
                label: splitCap.allowRow ? t("agent.openBeside") : t("shell.openBelow"),
                icon: (splitCap.allowRow ? "splitR" : "splitD") as "splitR" | "splitD",
                run: () => openFileTab(entry.path, splitCap.allowRow ? "right" : "down"),
              },
            ]
          : []),
      ];
    },
    [openFileTab, splitCap.mode, splitCap.allowRow, t],
  );
  return { openFileTab, openItems };
}

export function useFileTree(
  dirs: Record<string, DirState>,
  open: Record<string, boolean>,
  prefix: string,
  indexed = false,
) {
  const [q, setQ] = useState("");
  const deferred = useDeferredValue(q);
  const needle = q ? deferred.trim().toLowerCase() : "";
  const skip = indexed && !!needle;
  const items = useMemo(() => {
    const rows: FlatFileTreeItem[] = [];
    if (!skip) flattenFileTree("", 0, dirs, open, prefix, rows);
    return rows;
  }, [skip, dirs, open, prefix]);
  return { q, setQ, needle, items, open, prefix, dirs };
}

interface WorkspaceActions {
  wsId: string;
  canWrite: boolean;
  hasWriteAccess: boolean;
  dirtyPaths: ReadonlySet<string>;
  gitStatusByPath: ReadonlyMap<string, GitFileStatus>;
  promptCreate: (kind: "file" | "dir", baseDir?: string) => void;
  search: ReturnType<typeof useWorkspaceFiles>;
}

// Both sources own their reads and permissions. This is the only file list,
// including its search results, keyboard focus, gestures and scroll restoration.
export function FileTreePanel({
  model,
  scope,
  visible,
  activeFilePath,
  connectionLive,
  notice,
  workspace,
  index,
  statuses,
  pendingPaths,
  tabKey,
  setFolderOpen,
  collapseAll,
  refresh,
  retryDir,
  openFileTab,
  buildMenuItems,
}: {
  model: ReturnType<typeof useFileTree>;
  scope: string;
  visible: boolean;
  activeFilePath: string | null;
  connectionLive: boolean;
  notice?: ReactNode;
  workspace?: WorkspaceActions;
  index?: WorkspaceActions["search"] | undefined;
  statuses?: WorkspaceActions["gitStatusByPath"] | undefined;
  pendingPaths?: ReadonlySet<string>;
  tabKey: (path: string) => string;
  setFolderOpen: (path: string, expanded: boolean) => void;
  collapseAll: () => void;
  refresh: () => Promise<boolean>;
  retryDir: (path: string) => void;
  openFileTab: ReturnType<typeof useFileNavigation>["openFileTab"];
  buildMenuItems: (entry: FileEntry) => MenuItem[];
}) {
  const api = useShell(),
    t = useT();
  const { q, setQ, needle, items, dirs, open, prefix } = model;
  const { input } = useDeviceEnvironment();
  const tier = useFormTier();
  const touchMenu = !input.canHover || input.primaryPointer === "coarse";
  const tree = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const closing = useRef<{ top: number; rows: Element[] } | null>(null);
  const [menuRowPath, setMenuRowPath] = useState<string | null>(null);
  const [lastScope, setLastScope] = useState(scope);
  if (lastScope !== scope) {
    setLastScope(scope);
    setMenuRowPath(null);
    closing.current = null;
  }
  const connectionBlocked = !workspace && !connectionLive;
  const search = workspace?.search ?? index;
  const {
    dirtyPaths = pendingPaths,
    gitStatusByPath = statuses,
    hasWriteAccess,
    canWrite,
    promptCreate,
  } = workspace ?? {};
  const hasOpenFolders = Object.values(open).some(Boolean);
  const indexed = !!search;
  const files = search?.files;
  const rows = useMemo(() => {
    if (!needle) return items;
    if (!indexed) return items.filter((row) => row.kind !== "entry" || row.entry.name.toLowerCase().includes(needle));
    const matches: FlatFileTreeItem[] = [];
    for (const entry of files ?? []) {
      if (entry.path.toLowerCase().includes(needle))
        matches.push({ kind: "entry", entry, key: entry.path, depth: 0, expanded: false, loading: false });
    }
    return matches;
  }, [items, needle, files, indexed]);
  const { visibleTreeCount, focusTargetPath } = useMemo(() => {
    let visibleTreeCount = 0,
      first: string | undefined,
      selected = false;
    for (const item of rows)
      if (item.kind === "entry") {
        visibleTreeCount++;
        first ??= item.entry.path;
        if (item.entry.path === activeFilePath) selected = true;
      }
    return { visibleTreeCount, focusTargetPath: selected ? activeFilePath : first };
  }, [rows, activeFilePath]);
  useFileTreeMotion(tree, scrollRef, items, visible && !needle ? scope : null, closing);
  const savedTop = useSidebarScroll(scrollRef, scope, "files", needle, visible, "after-layout");
  const handleActivateEntry = useCallback(
    (entry: FileEntry, row: HTMLElement, force = false) => {
      if (entry.kind !== "dir") return openFileTab(entry.path, undefined, force);
      const expanded = !!open[prefix + entry.path];
      closing.current = expanded && !needle ? captureClosingFolder(row, scrollRef.current) : null;
      if (needle) setQ("");
      setFolderOpen(entry.path, !expanded);
    },
    [open, prefix, setFolderOpen, needle, setQ, openFileTab],
  );
  const handleCreateInDir = useCallback((path: string) => promptCreate?.("file", path), [promptCreate]);
  const handleOpenMenu = useCallback(
    (entry: FileEntry, anchor: HTMLElement, point?: { x: number; y: number }) => {
      setMenuRowPath(entry.path);
      api.overlays.menu(anchor, buildMenuItems(entry), {
        ...(point ? { point } : { align: "end" as const }),
        onClose: () => setMenuRowPath((cur) => (cur === entry.path ? null : cur)),
      });
    },
    [api.overlays, buildMenuItems],
  );

  const reloadFeedback = useReloadFeedback(scope);
  const refreshDisabled = needle && search ? !search.live : !workspace && (connectionBlocked || !dirs[""] || !visible);
  const reload = () => (needle && search ? search.retry() : refresh());
  const handleManualRefresh = () => {
    triggerHaptic(api.platform, api.ui, "light");
    void reloadFeedback.run(reload);
  };
  const rootState = dirs[""];
  const renderFlatTreeItem = (item: FlatFileTreeItem) => {
    const capped = Math.min(item.depth, MAX_VISUAL_DEPTH);
    switch (item.kind) {
      case "error":
      case "refreshError":
        return (
          <div key={item.key} className="empty-note err ftree-inline-err" style={{ "--d": capped } as CSSProperties}>
            <span className="grow">{item.message}</span>
            <button
              type="button"
              className="btn xs ghost"
              disabled={!connectionLive}
              onClick={() => retryDir(item.path)}
            >
              {t("common.retry")}
            </button>
          </div>
        );
      case "entry": {
        const isDir = item.entry.kind === "dir";
        return (
          <FileTreeRow
            key={item.key}
            entry={item.entry}
            depth={needle ? 0 : item.depth}
            expanded={item.expanded}
            loading={item.loading && connectionLive}
            branchActive={isDir && Boolean(activeFilePath?.startsWith(`${item.entry.path}/`))}
            tabIndex={item.entry.path === focusTargetPath ? 0 : -1}
            selected={!isDir && activeFilePath === item.entry.path}
            menuOpen={menuRowPath === item.entry.path}
            tabKey={tabKey}
            wsId={workspace?.wsId}
            disabled={connectionBlocked && (!isDir || !dirs[item.entry.path])}
            needle={needle}
            folder={needle ? parentDirOf(item.entry.path) : ""}
            isDirty={!isDir && !!dirtyPaths?.has(item.entry.path)}
            gitStatus={!isDir ? gitStatusByPath?.get(item.entry.path) : undefined}
            canWrite={!!canWrite}
            t={t}
            touchMenu={touchMenu}
            onActivate={handleActivateEntry}
            onCreateFile={handleCreateInDir}
            onOpenMenu={handleOpenMenu}
          />
        );
      }
    }
  };

  return (
    <div className="fpanel">
      {notice}
      <FilePanelHeader
        tree={tree}
        q={q}
        setQ={setQ}
        needle={needle}
        label={t(indexed ? "right.filesFilter" : "team.filterFiles")}
        visibleTreeCount={visibleTreeCount}
        hasOpenFolders={hasOpenFolders}
        collapseAll={collapseAll}
        phase={reloadFeedback.phase}
        refreshDisabled={refreshDisabled}
        onRefresh={handleManualRefresh}
        meta={
          dirtyPaths && dirtyPaths.size > 0 ? (
            <span className="f-unsaved-pill" title={t("files.unsavedCount", { n: dirtyPaths.size })}>
              <span className="f-dirty-dot" aria-hidden="true" />
              <span>{t("files.unsavedCount", { n: dirtyPaths.size })}</span>
            </span>
          ) : null
        }
        actions={
          hasWriteAccess && promptCreate ? (
            <>
              <button
                type="button"
                className="ibtn sm"
                data-tip={t("files.newFile")}
                aria-label={t("files.newFile")}
                disabled={!canWrite}
                onClick={() => promptCreate("file")}
              >
                <Icon name="filePlus" cls="sm" />
              </button>
              <button
                type="button"
                className="ibtn sm"
                data-tip={t("files.newFolder")}
                aria-label={t("files.newFolder")}
                disabled={!canWrite}
                onClick={() => promptCreate("dir")}
              >
                <Icon name="folderPlus" cls="sm" />
              </button>
              <span className="ftoolbar-sep" aria-hidden="true" />
            </>
          ) : null
        }
      />

      <PullToRefresh
        className="ftree"
        scrollRef={scrollRef}
        disabled={refreshDisabled || (tier !== "mobile" && input.primaryPointer !== "coarse")}
        onRefresh={() => {
          void reload();
        }}
        onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
      >
        <div
          ref={tree}
          className="ftree-inner"
          role="tree"
          aria-label={t("right.files")}
          onKeyDown={(event) => treeKeyDown(event, ".fbar input")}
        >
          {needle && search?.error && rows.length ? (
            <div className="empty-note err ftree-inline-err" role="status">
              <span className="grow">{search.error}</span>
              <button type="button" className="btn xs ghost" disabled={!search.live} onClick={() => search.retry()}>
                {t("common.retry")}
              </button>
            </div>
          ) : null}
          {rows.length ? (
            <InspectorTreeRows
              key={needle ? `search:${scope}:${needle}` : scope}
              savedTop={savedTop}
              scrollRef={scrollRef}
              visible={visible}
              items={rows}
              itemKey={treeItemKey}
              renderItem={renderFlatTreeItem}
            />
          ) : needle && search?.error ? (
            <EmptyState
              surface="rail"
              scene="error"
              tone="error"
              role="status"
              title={t("right.noMatch")}
              body={search.error}
              actions={
                <button type="button" className="btn sm" disabled={!search.live} onClick={() => search.retry()}>
                  {t("common.retry")}
                </button>
              }
            />
          ) : needle && search && !search.files ? (
            <InspectorLoading
              label={t(search.live ? "palette.loadingFiles" : "conn.reconnecting")}
              reconnecting={!search.live}
            />
          ) : !search && !rootState && connectionBlocked ? (
            <div className="empty-note">{t("team.disconnected")}</div>
          ) : (!needle || !search) && (!rootState || rootState.status === "loading") ? (
            <InspectorLoading label={t("palette.loadingFiles")} />
          ) : needle ? (
            <EmptyState
              surface="rail"
              scene="search"
              role="status"
              title={t("right.noMatch")}
              actions={
                <button type="button" className="btn sm" onClick={() => setQ("")}>
                  {t("right.clearFilter")}
                </button>
              }
            />
          ) : (
            <EmptyState
              surface="rail"
              scene="files"
              title={t("right.emptyDir")}
              actions={
                canWrite && promptCreate ? (
                  <button type="button" className="btn sm" onClick={() => promptCreate("file")}>
                    <Icon name="filePlus" cls="sm" />
                    {t("files.newFile")}
                  </button>
                ) : undefined
              }
            />
          )}
        </div>
      </PullToRefresh>
      {needle && search?.limited ? (
        <div className="ftree-foot is-warn" role="status">
          <Icon name="info" cls="xs" />
          <span>{t("right.searchLimited")}</span>
        </div>
      ) : null}
    </div>
  );
}
const FileTreeRow = memo(function FileTreeRow({
  entry: e,
  depth: d,
  expanded,
  loading = false,
  branchActive = false,
  tabIndex,
  selected,
  menuOpen,
  tabKey,
  wsId,
  disabled,
  needle,
  folder,
  isDirty,
  gitStatus,
  canWrite,
  t,
  touchMenu,
  onActivate,
  onCreateFile,
  onOpenMenu,
}: {
  entry: FileEntry;
  depth: number;
  expanded: boolean;
  loading?: boolean;
  branchActive?: boolean;
  tabIndex: number;
  selected: boolean;
  menuOpen: boolean;
  tabKey: (path: string) => string;
  wsId: string | undefined;
  disabled: boolean;
  needle: string;
  folder: string;
  isDirty: boolean;
  gitStatus: GitFileStatus | undefined;
  canWrite: boolean;
  t: T;
  touchMenu: boolean;
  onActivate: (entry: FileEntry, row: HTMLElement, force?: boolean) => void;
  onCreateFile: (dirPath: string) => void;
  onOpenMenu: (entry: FileEntry, anchor: HTMLElement, point?: { x: number; y: number }) => void;
}) {
  const api = useShell();
  const rowRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dir = e.kind === "dir";
  const visualDepth = Math.min(d, MAX_VISUAL_DEPTH);

  // Keep the controls mounted after the first interaction, including while a
  // download is pending. Untouched rows only need the always-visible touch menu.
  const [activated, setActivated] = useState(false);
  const actions = !touchMenu && (activated || menuOpen);
  const activate = touchMenu || activated ? undefined : () => setActivated(true);

  useEffect(
    () => () => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
    },
    [],
  );

  const cancelHoverPrefetch = () => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const longPress = useTouchDragLongPress({
    enabled: !disabled,
    ...(!dir
      ? {
          dragToward: "left" as const,
          getDragPayload: () => ({
            tabKey: tabKey(e.path),
            title: e.name,
            fromPaneId: null,
            mention: wsId
              ? {
                  kind: "file" as const,
                  ref: e.path,
                  label: e.name,
                  token: fileMentionToken(e.path),
                }
              : null,
            origin: "right-sheet" as const,
          }),
        }
      : {}),
    onLongPress: ({ x, y }) => {
      const el = rowRef.current;
      if (!el) return;
      onOpenMenu(e, el, { x, y });
    },
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });

  return (
    <div
      ref={rowRef}
      className={`row frow${dir ? " is-dir" : " is-file"}${menuOpen ? " menu-open" : ""}`}
      role="treeitem"
      tabIndex={tabIndex}
      style={{ "--d": visualDepth } as CSSProperties}
      data-d={d}
      data-branch-active={branchActive ? "true" : undefined}
      data-touch-drag={dir ? undefined : ""}
      data-pressing={longPress.pressing ? "true" : undefined}
      data-drag-armed={longPress.dragArmed ? "true" : undefined}
      aria-level={d + 1}
      aria-expanded={dir ? expanded : undefined}
      aria-busy={loading || undefined}
      aria-disabled={disabled || undefined}
      aria-selected={selected}
      aria-label={needle ? e.path : e.name}
      draggable={(!dir && !disabled) || undefined}
      onDragStart={
        dir || disabled
          ? undefined
          : (ev) => {
              ev.dataTransfer.setData(TAB_DRAG_TYPE, tabKey(e.path));
              if (wsId) ev.dataTransfer.setData("text/plain", e.path);
            }
      }
      onFocus={activate}
      onMouseEnter={activate}
      onPointerEnter={(ev) => {
        if (ev.pointerType !== "mouse" && ev.pointerType !== "pen") return;
        if (dir || !wsId) return;
        cancelHoverPrefetch();
        hoverTimerRef.current = setTimeout(() => {
          hoverTimerRef.current = null;
          prefetchWorkspaceFile(api.host, wsId, e.path, { priority: "hover" });
        }, HOVER_PREFETCH_DELAY_MS);
      }}
      onPointerLeave={dir ? undefined : cancelHoverPrefetch}
      onPointerDown={(ev) => {
        if ((ev.target as Element | null)?.closest(".frow-acts")) return;
        if (wsId && !dir && ev.button === 0) {
          cancelHoverPrefetch();
          prefetchWorkspaceFile(api.host, wsId, e.path, { priority: "commit" });
        }
        longPress.onPointerDown(ev);
      }}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onClick={(ev) => {
        if ((ev.target as Element).closest(".frow-acts")) return;
        if (!disabled) onActivate(e, ev.currentTarget, ev.altKey);
      }}
      onContextMenu={(ev) => {
        ev.preventDefault();
        if (!disabled) onOpenMenu(e, ev.currentTarget, { x: ev.clientX, y: ev.clientY });
      }}
      onKeyDown={(ev) => {
        if ((ev.target as Element).closest(".frow-acts")) return;
        if (disabled) return;
        if (
          ev.key === "Enter" ||
          ev.key === " " ||
          (dir && ((!expanded && ev.key === "ArrowRight") || (expanded && ev.key === "ArrowLeft")))
        ) {
          ev.preventDefault();
          onActivate(e, ev.currentTarget, ev.key === "Enter" && ev.ctrlKey);
        }
      }}
    >
      <TreeGuides visualDepth={visualDepth} />
      <span className="row-pill">
        <FileTreeLabel entry={e} expanded={expanded} needle={needle} />
        {loading ? <InspectorLoading inline label={t("palette.loadingFiles")} /> : null}
        {needle && folder ? (
          <span className="meta f-match-path" title={folder}>
            {folder}
          </span>
        ) : null}
        {isDirty ? (
          <span className="f-dirty-dot" role="img" title={t("file.unsaved")} aria-label={t("file.unsaved")} />
        ) : null}
        {gitStatus ? <span className={`fs ${gitStatus}`}>{gitStatus}</span> : null}
        <span className="frow-acts">
          {actions && wsId ? (
            <FileActions source={workspaceFileSource(api, wsId, e.path)} canDownload={!dir} tabIndex={-1} />
          ) : null}
          {actions && dir && canWrite ? (
            <button
              type="button"
              className="ibtn sm"
              tabIndex={-1}
              data-tip={t("files.newFile")}
              aria-label={t("files.newFile")}
              onClick={() => onCreateFile(e.path)}
            >
              <Icon name="filePlus" cls="sm" />
            </button>
          ) : null}
          {!disabled && (actions || touchMenu) ? (
            <button
              type="button"
              className="ibtn sm"
              tabIndex={-1}
              aria-label={t("file.actions")}
              aria-haspopup="menu"
              onClick={(ev) => onOpenMenu(e, ev.currentTarget)}
            >
              <Icon name="more" cls="sm" />
            </button>
          ) : null}
        </span>
      </span>
    </div>
  );
});
