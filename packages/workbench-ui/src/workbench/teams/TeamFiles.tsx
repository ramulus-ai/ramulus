import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { FileIcon, Icon } from "../../icons.tsx";
import { pathCopyItem } from "../../model/entity-copy.ts";
import { type Seats, useShell } from "../../shell/context.ts";
import { deferredSurface } from "../../ui/lazy-chunk.tsx";
import type { DirState } from "../FileTreeLabel.tsx";
import { applyListing, FileTreePanel, useFileNavigation, useFileTree } from "../FileTreePanel.tsx";
import { InspectorLoading } from "../InspectorLoading.tsx";
import { FileNameCopyButton } from "../preview/Controls.tsx";
import { PreviewHeaderProvider, usePreviewHeaderHost } from "../preview/header-slot.tsx";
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
  const header = usePreviewHeaderHost();
  const name = path.split("/").at(-1) ?? path;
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
    <PreviewHeaderProvider value={header.contextValue}>
      <div className="file-preview">
        <div className="fv-head">
          <span className="fv-icon">
            <FileIcon name={path} />
          </span>
          <span className="fv-path" title={path}>
            {path !== name && <span className="fv-dir">{path.slice(0, -name.length)}</span>}
            <FileNameCopyButton name={name} resetKey={path} />
          </span>
          <div className="fv-slot" ref={header.slotRef} />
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
    </PreviewHeaderProvider>
  );
}

export function TeamInspector({
  activeKey,
  seat = "dock",
  visible = true,
}: {
  activeKey: string | null;
  seat?: Seats["right"];
  visible?: boolean;
}) {
  const t = useT(),
    source = useTeamSource(activeKey);
  const { id, workspace, item } = teamTarget(activeKey);
  const session = source?.session;
  const scope = session?.view.workspaces.find((ws) => ws.id === workspace);
  if (!session || !scope)
    return <div className="empty-note">{t(source?.connecting ? "team.loading" : "team.disconnected")}</div>;
  return (
    <div className="rb-wb">
      <TeamDirectory
        key={JSON.stringify([
          id,
          workspace,
          session.view.authorityId,
          session.view.level,
          session.view.sharingRevision,
        ])}
        {...{ session, id, workspace, item, visible }}
        overlay={seat !== "dock"}
        offline={!!source?.offline}
      />
    </div>
  );
}

function TeamDirectory({
  session,
  id,
  workspace,
  item,
  visible,
  offline,
  overlay,
}: {
  session: TeamSession;
  id: string;
  workspace: string;
  item: string;
  visible: boolean;
  offline: boolean;
  overlay: boolean;
}) {
  const api = useShell(),
    t = useT();
  const [dirs, setDirs] = useState<Record<string, DirState>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const model = useFileTree(dirs, open, "dir:");
  const { items } = model;
  const { connection, paths } = session;
  const tabKey = useCallback(
    (path: string) => {
      for (const [key, value] of paths) if (value === path && teamTarget(key).workspace === workspace) return key;
      const ref = teamTab(id, workspace, `~${crypto.randomUUID()}`);
      paths.set(ref, path);
      return ref;
    },
    [paths, workspace, id],
  );
  const { openFileTab, openItems } = useFileNavigation(tabKey, overlay);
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
        setDirs((prev) =>
          applyListing(
            prev,
            path,
            data.entries.map((e) => ({
              kind: e.directory ? "dir" : "file",
              size: null,
              name: e.name,
              path: path ? `${path}/${e.name}` : e.name,
            })),
          ),
        );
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

  const needed = useMemo(() => {
    const needed = new Set<string>();
    if (visible && !offline) {
      needed.add("");
      for (const row of items) if (row.kind === "entry" && row.expanded) needed.add(row.entry.path);
    }
    return needed;
  }, [items, visible, offline]);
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
    if (offline || !visible) return false;
    // Reload collapsed directories on their next expansion.
    setDirs((prev) => Object.fromEntries(Object.entries(prev).filter(([path]) => needed.has(path))));
    return (await Promise.all(Array.from(needed, load))).every(Boolean);
  };
  const setFolderOpen = useCallback((path: string, expanded: boolean) => {
    setOpen((prev) => ({ ...prev, [`dir:${path}`]: expanded }));
  }, []);
  return (
    <FileTreePanel
      model={model}
      scope={workspace}
      visible={visible}
      connectionLive={!offline}
      activeFilePath={paths.get(teamTab(id, workspace, item)) ?? null}
      tabKey={tabKey}
      openFileTab={openFileTab}
      setFolderOpen={setFolderOpen}
      collapseAll={() => setOpen({})}
      refresh={refresh}
      retryDir={(path) => void load(path)}
      buildMenuItems={(entry) => [...openItems(entry), pathCopyItem(api, entry.path, false)]}
    />
  );
}
