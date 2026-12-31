import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { FileIcon, Icon } from "../../icons.tsx";
import { useFormTier, useShell } from "../../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../../shell/environment.ts";
import { treeKeyDown } from "../../shell/TreeRow.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { deferredSurface } from "../../ui/lazy-chunk.tsx";
import { PullToRefresh } from "../../ui/PullToRefresh.tsx";
import { useReloadFeedback } from "../../ui/ReloadButton.tsx";
import { FilePanelHeader } from "../FilePanelHeader.tsx";
import {
  type DirState,
  FileTreeLabel,
  type FlatFileTreeItem,
  flattenFileTree,
  MAX_VISUAL_DEPTH,
  TreeGuides,
  treeItemKey,
} from "../FileTreeLabel.tsx";
import { InspectorLoading } from "../InspectorLoading.tsx";
import { InspectorTreeRows } from "../InspectorTreeRows.tsx";
import { captureClosingFolder, useFileTreeMotion } from "../use-file-tree-motion.ts";
import { errorText } from "./error.ts";
import { type TeamSession, teamTab, teamTarget, useTeamSource } from "./sessions.ts";
import "../inspector-body.css";
import "../preview/preview.css";

const SourcePreview = deferredSurface(() => import("../preview/SourcePreview.tsx"));

export function TeamFile({
  session: { connection },
  workspace,
  path,
}: {
  session: TeamSession;
  workspace: string;
  path: string;
}) {
  const t = useT();
  const [text, setText] = useState<string>();
  const [error, setError] = useState("");
  const [request, retry] = useState({ path });
  useEffect(() => {
    const ctrl = new AbortController();
    setError("");
    setText(undefined);
    void connection
      .files(workspace, request.path, ctrl.signal)
      .then((file) => {
        if (ctrl.signal.aborted) return;
        if (file.text === null) setError(t("team.textOnly"));
        else setText(file.text);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(e?.status === 413 ? t("team.textOnly") : errorText(t, e));
      });
    return () => ctrl.abort();
  }, [connection, workspace, request, t]);
  return (
    <div className="file-preview">
      <div className="fv-head">
        <span className="fv-icon">
          <FileIcon name={path} />
        </span>
        <span className="fv-path ell" title={path}>
          {path}
        </span>
        <button type="button" className="ibtn sm" aria-label={t("team.refresh")} onClick={() => retry({ path })}>
          <Icon name="reload" />
        </button>
      </div>
      {error ? (
        <div className="notice err" role="alert">
          {error}
        </div>
      ) : text === undefined ? (
        <InspectorLoading label={t("file.loading")} />
      ) : (
        <SourcePreview path={path} text={text} editable={false} canSendSelection={false} />
      )}
    </div>
  );
}

export function TeamInspector({ activeKey, visible = true }: { activeKey: string | null; visible?: boolean }) {
  const t = useT(),
    source = useTeamSource(activeKey);
  const { id, workspace, item } = teamTarget(activeKey);
  const session = source?.session;
  const scope = session?.view.workspaces.find((ws) => ws.id === workspace);
  if (!session || !scope)
    return <div className="empty-note">{t(source?.connecting ? "team.loading" : "team.disconnected")}</div>;
  return (
    <div className="rb-wb">
      <SharedTree
        key={JSON.stringify([
          id,
          workspace,
          session.view.authorityId,
          session.view.level,
          session.view.sharingRevision,
        ])}
        {...{ session, id, workspace, item, visible }}
        offline={!!source?.offline}
      />
    </div>
  );
}

function SharedTree({
  session,
  id,
  workspace,
  item,
  visible,
  offline,
}: {
  session: TeamSession;
  id: string;
  workspace: string;
  item: string;
  visible: boolean;
  offline: boolean;
}) {
  const api = useShell(),
    t = useT();
  const tier = useFormTier();
  const env = useDeviceEnvironment();
  const tree = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const closing = useRef<{ top: number; rows: Element[] } | null>(null);
  const feedback = useReloadFeedback(workspace);
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const [dirs, setDirs] = useState<Record<string, DirState>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const { connection, paths } = session;
  const pending = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const requests = pending.current;
    return () => {
      for (const ctrl of requests.values()) ctrl.abort();
      requests.clear();
    };
  }, []);
  const load = useCallback(
    async (path: string) => {
      const requests = pending.current;
      if (requests.has(path)) return false;
      const ctrl = new AbortController();
      requests.set(path, ctrl);
      try {
        const data = await connection.files(workspace, path, ctrl.signal);
        if (ctrl.signal.aborted) return false;
        setDirs((prev) => ({
          ...prev,
          [path]: {
            status: "ready",
            entries: data.entries.map((e) => ({
              kind: e.directory ? "dir" : "file",
              size: null,
              name: e.name,
              path: path ? `${path}/${e.name}` : e.name,
            })),
          },
        }));
        return true;
      } catch (e) {
        if (!ctrl.signal.aborted)
          setDirs((prev) => ({ ...prev, [path]: { status: "error", message: errorText(t, e) } }));
        return false;
      } finally {
        if (requests.get(path) === ctrl) requests.delete(path);
      }
    },
    [connection, workspace, t],
  );

  const { items, count, needed } = useMemo(() => {
    const items: FlatFileTreeItem[] = [];
    const count = flattenFileTree("", 0, dirs, open, "dir:", items);
    const needed = new Set<string>();
    if (visible && !offline) {
      needed.add("");
      for (const row of items) if (row.kind === "entry" && row.expanded) needed.add(row.entry.path);
    }
    return { items, count, needed };
  }, [dirs, open, visible, offline]);
  useEffect(() => {
    const requests = pending.current;
    for (const [path, ctrl] of requests) {
      if (needed.has(path)) continue;
      ctrl.abort();
      requests.delete(path);
    }
    for (const path of needed) {
      if (!Object.hasOwn(dirs, path)) void load(path);
    }
  }, [needed, dirs, load]);
  const refresh = async () => {
    if (offline || !visible || feedback.phase === "spinning") return;
    // A collapsed folder must reload the next time it opens after a refresh.
    setDirs((prev) => Object.fromEntries(Object.entries(prev).filter(([path]) => needed.has(path))));
    await feedback.run(async () => {
      const results = await Promise.all(Array.from(needed, load));
      return results.every(Boolean);
    });
  };

  // A team connection lists individual directories. Filtering must never walk
  // unopened folders or consult the personal Host's workspace index.
  const rows = needle
    ? items.filter((row) => row.kind !== "entry" || row.entry.name.toLowerCase().includes(needle))
    : items;
  const visibleTreeCount = needle ? rows.filter((row) => row.kind === "entry").length : count;
  useFileTreeMotion(tree, scroll, items, visible && !needle ? workspace : null, closing);
  const selected = paths.get(teamTab(id, workspace, item));
  const focusPath =
    rows.find((row) => row.kind === "entry" && row.entry.path === selected)?.key ??
    rows.find((row) => row.kind === "entry")?.key;
  const render = (row: FlatFileTreeItem) => {
    if (row.kind !== "entry")
      return (
        <div key={row.key} className="empty-note err ftree-inline-err">
          {row.message}
          <button
            type="button"
            className="btn xs"
            disabled={offline}
            onClick={() => {
              setDirs((s) => {
                const next = { ...s };
                delete next[row.path];
                return next;
              });
            }}
          >
            {t("common.retry")}
          </button>
        </div>
      );
    const { entry, expanded, loading } = row;
    const depth = needle ? 0 : row.depth;
    const folder = needle && entry.path.slice(0, entry.path.lastIndexOf("/") + 1);
    const dir = entry.kind === "dir";
    const visualDepth = Math.min(depth, MAX_VISUAL_DEPTH);
    const activate = (element: HTMLElement) => {
      if (dir) {
        closing.current = expanded && !needle ? captureClosingFolder(element, scroll.current) : null;
        if (needle) setQ("");
        setOpen((prev) => ({ ...prev, [`dir:${entry.path}`]: !expanded }));
        return;
      }
      const ref =
        Array.from(paths).find(([tab, path]) => teamTarget(tab).workspace === workspace && path === entry.path)?.[0] ??
        teamTab(id, workspace, `~${crypto.randomUUID()}`);
      paths.set(ref, entry.path);
      api.openTab(ref, { dest: "workbench", beside: true });
    };
    return (
      <button
        type="button"
        key={row.key}
        className={`row frow ${dir ? "is-dir" : "is-file"}`}
        role="treeitem"
        data-d={depth}
        style={{ "--d": visualDepth } as CSSProperties}
        aria-level={depth + 1}
        aria-expanded={dir ? expanded : undefined}
        disabled={offline && (!dir || !dirs[entry.path])}
        aria-selected={!dir && selected === entry.path}
        aria-label={needle ? entry.path : entry.name}
        aria-busy={loading || undefined}
        tabIndex={focusPath === entry.path ? 0 : -1}
        onClick={(e) => activate(e.currentTarget)}
        onKeyDown={(e) => {
          if (dir && ((expanded && e.key === "ArrowLeft") || (!expanded && e.key === "ArrowRight"))) {
            e.preventDefault();
            activate(e.currentTarget);
          }
        }}
      >
        <TreeGuides visualDepth={visualDepth} />
        <span className="row-pill">
          <FileTreeLabel entry={entry} expanded={expanded} needle={needle} />
          {folder && (
            <span className="meta f-match-path" title={folder}>
              {folder}
            </span>
          )}
          {loading && <InspectorLoading inline label={t("palette.loadingFiles")} />}
        </span>
      </button>
    );
  };
  return (
    <div className="fpanel">
      <FilePanelHeader
        tree={tree}
        q={q}
        setQ={setQ}
        needle={needle}
        label={t("team.filterFiles")}
        visibleTreeCount={visibleTreeCount}
        hasOpenFolders={Object.values(open).some(Boolean)}
        collapseAll={() => setOpen({})}
        phase={feedback.phase}
        refreshDisabled={offline || !dirs[""] || feedback.phase === "spinning"}
        onRefresh={() => {
          triggerHaptic(api.platform, api.ui, "light");
          void refresh();
        }}
        meta={
          <>
            {visibleTreeCount > 0 && <span className="ftoolbar-sep" aria-hidden="true" />}
            <span className="ftoolbar-count">{t("team.read")}</span>
          </>
        }
      />
      <PullToRefresh
        className="ftree"
        scrollRef={scroll}
        onRefresh={refresh}
        disabled={offline || (tier !== "mobile" && env.input.primaryPointer !== "coarse")}
        onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
      >
        <div
          ref={tree}
          className="ftree-inner"
          role="tree"
          aria-label={t("right.files")}
          onKeyDown={(e) => treeKeyDown(e, ".fbar input")}
        >
          {offline && !dirs[""] ? (
            <div className="empty-note">{t("team.disconnected")}</div>
          ) : !dirs[""] ? (
            <InspectorLoading label={t("palette.loadingFiles")} />
          ) : !rows.length && needle ? (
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
          ) : !rows.length ? (
            <EmptyState surface="rail" scene="files" title={t("right.emptyDir")} />
          ) : (
            <InspectorTreeRows
              items={rows}
              itemKey={treeItemKey}
              renderItem={render}
              scrollRef={scroll}
              savedTop={0}
              visible={visible}
            />
          )}
        </div>
      </PullToRefresh>
    </div>
  );
}
