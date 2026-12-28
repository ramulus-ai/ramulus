import type { PluginRun, PluginWorkspaceOperation, PluginWorkspacePreview } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../i18n.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { type PluginTarget, usePluginMutation } from "./connection.ts";
import { pluginProblemMessage } from "./problem.ts";

function operationPath(operation: PluginWorkspaceOperation) {
  return operation.type === "rename" ? `${operation.from} → ${operation.to}` : operation.path;
}

/** Human review for a plugin's directory batch. The Host owns the selected root,
 * versions and final write. This component only holds the short-lived preview.
 */
export function WorkspaceBatchReview({
  target,
  run,
  offline,
  refresh,
}: {
  target: PluginTarget;
  run: PluginRun;
  offline: boolean;
  refresh: () => void;
}) {
  const t = useT();
  const overlays = useOverlays();
  const { busy, failure, perform } = usePluginMutation();
  const [rootPath, setRootPath] = useState("");
  const [preview, setPreview] = useState<PluginWorkspacePreview | null>(null);
  const [applied, setApplied] = useState(false);
  const [stale, setStale] = useState(false);
  const [treePaths, setTreePaths] = useState<readonly string[] | null>(null);
  const [treeOpen, setTreeOpen] = useState(false);
  const [treeBusy, setTreeBusy] = useState(false);
  const [treeFailure, setTreeFailure] = useState(false);
  const operations = run.workspacePlan ?? [];
  const directories = useMemo(() => {
    if (!treePaths) return [];
    const paths = new Set<string>([""]);
    for (const file of treePaths) {
      const parts = file.split("/");
      parts.pop();
      let current = "";
      for (const part of parts) {
        current = current ? `${current}/${part}` : part;
        paths.add(current);
      }
    }
    return [...paths].sort((a, b) => {
      const depth = (value: string) => (value ? value.split("/").length : 0);
      return depth(a) - depth(b) || a.localeCompare(b);
    });
  }, [treePaths]);

  // The reset intentionally follows the run and plan identity even though the
  // effect only clears local state.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the plugin plan identity changes
  useEffect(() => {
    setRootPath("");
    setPreview(null);
    setApplied(false);
    setStale(false);
    setTreePaths(null);
    setTreeOpen(false);
    setTreeFailure(false);
  }, [run.runId, JSON.stringify(operations)]);

  useEffect(() => {
    if (!preview || typeof target.api.watchWorkspaceFiles !== "function") return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, target.session]);
    const prefix = preview.rootPath ? `${preview.rootPath}/` : "";
    void (async () => {
      try {
        for await (const event of target.api.watchWorkspaceFiles(target.workspaceId, undefined, signal)) {
          if (signal.aborted) return;
          const affected =
            !preview.rootPath ||
            !event.paths ||
            event.paths.length === 0 ||
            event.paths.some((path) => path === preview.rootPath || path.startsWith(prefix));
          if (affected) {
            setPreview(null);
            setStale(true);
            return;
          }
        }
      } catch {
        // A closing or revoked stream invalidates the preview through the Host
        // request itself. It must not turn a background watcher into a crash.
      }
    })();
    return () => controller.abort();
  }, [preview, target]);

  if (!operations.length || !target.operator) return null;

  const previewBatch = () =>
    void perform(async () => {
      const root = await target.api.openWorkspaceRoot(target.workspaceId, rootPath, target.session);
      const next = await target.api.previewWorkspaceBatch(
        target.workspaceId,
        { handle: root.handle, operations },
        target.session,
      );
      setPreview(next);
      setStale(false);
      setApplied(false);
    });

  const openTree = () => {
    if (treeOpen) {
      setTreeOpen(false);
      return;
    }
    if (treePaths) {
      setTreeOpen(true);
      return;
    }
    if (typeof target.client.workspaceTree !== "function") {
      setTreeFailure(true);
      return;
    }
    setTreeBusy(true);
    setTreeFailure(false);
    void target.client
      .workspaceTree(target.workspaceId, target.session)
      .then((tree) => {
        if (target.session.aborted) return;
        setTreePaths(tree.files);
        setTreeOpen(true);
      })
      .catch(() => {
        if (!target.session.aborted) setTreeFailure(true);
      })
      .finally(() => setTreeBusy(false));
  };

  const chooseRoot = (path: string) => {
    setRootPath(path);
    setPreview(null);
    setStale(false);
    setTreeOpen(false);
  };

  const applyBatch = () =>
    void perform(async () => {
      if (!preview) throw Error("scope_changed");
      const confirmed = await overlays.confirm({
        title: t("plugins.applyEdit"),
        body: [preview.rootPath || ".", `${preview.changes.length} ${t("management.records")}`].join(" · "),
        danger: true,
      });
      if (!confirmed) return;
      await target.api.applyWorkspaceBatch(
        target.workspaceId,
        {
          handle: preview.handle,
          requestDigest: preview.requestDigest,
          operations: preview.operations,
        },
        target.session,
      );
      setApplied(true);
      refresh();
    });

  return (
    <div className="plugin-stack plugin-workspace-batch">
      <strong>{t("plugins.applyEdit")}</strong>
      <div className="plugin-line">
        <label className="plugin-grow">
          {t("management.workspace")}
          <input
            className="input"
            value={rootPath}
            disabled={busy || offline || applied}
            onChange={(event) => {
              setRootPath(event.target.value);
              setPreview(null);
              setStale(false);
            }}
            placeholder="."
            aria-label={t("management.workspace")}
            dir="ltr"
          />
        </label>
        <button
          type="button"
          className="btn sm"
          disabled={busy || offline || applied || treeBusy}
          onClick={openTree}
          aria-expanded={treeOpen}
        >
          {treeBusy ? t("common.loading") : t("management.workspace")}
        </button>
        <button type="button" className="btn sm" disabled={busy || offline || applied} onClick={previewBatch}>
          {t("management.preview")}
        </button>
      </div>
      {treeOpen ? (
        <div className="plugin-workspace-tree" role="tree" aria-label={t("management.workspace")}>
          {directories.map((path) => (
            <button
              key={path || "."}
              type="button"
              className="btn sm"
              role="treeitem"
              aria-selected={rootPath === path}
              onClick={() => chooseRoot(path)}
              dir="ltr"
            >
              {path || "."}
            </button>
          ))}
        </div>
      ) : null}
      {treeFailure ? (
        <span className="plugin-warning" role="status">
          {t("plugins.unavailable")}
        </span>
      ) : null}
      <div className="plugin-entry">
        <span className="plugin-caption">{operations.length}</span>
        <div className="plugin-stack">
          {operations.map((operation) => (
            <code key={`${operation.type}-${operationPath(operation)}`} dir="ltr">
              {operation.type} · {operationPath(operation)}
            </code>
          ))}
        </div>
      </div>
      {preview ? (
        <div className="plugin-preview plugin-stack">
          <div className="plugin-line">
            <strong className="plugin-grow">{preview.rootPath || "."}</strong>
            <span className="plugin-caption" dir="ltr">
              {preview.requestDigest.slice(0, 12)}
            </span>
          </div>
          {preview.changes.map((change) => (
            <div className="plugin-line" key={`${change.type}-${change.path}-${change.to ?? ""}`}>
              <code>{change.type}</code>
              <span className="plugin-grow" dir="ltr">
                {change.type === "rename" ? `${change.path} → ${change.to}` : change.path}
              </span>
              {change.afterBytes !== undefined ? <span className="plugin-caption">{change.afterBytes} B</span> : null}
            </div>
          ))}
          <button type="button" className="btn sm primary" disabled={busy || offline || applied} onClick={applyBatch}>
            {applied ? t("plugins.editApplied") : t("plugins.applyEdit")}
          </button>
        </div>
      ) : null}
      {stale ? (
        <span className="plugin-warning" role="status">
          {t("plugins.scopeChanged")}
        </span>
      ) : null}
      {failure ? (
        <div className="plugin-line plugin-warning plugin-problem" role="status">
          <span className="plugin-grow">{t(pluginProblemMessage(failure))}</span>
          <button type="button" className="btn xs" onClick={refresh}>
            {t("right.refresh")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
