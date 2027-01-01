import type { PluginRun, PluginWorkspaceOperation, PluginWorkspacePreview } from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { PluginDiff } from "./PluginDiff.tsx";
import { pluginProblemMessage } from "./problem.ts";

const verbs = {
  create: "files.createOk",
  replace: "editor.replace",
  rename: "common.rename",
  delete: "common.delete",
} as const;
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
  const { busy, failure, perform, clearFailure } = usePluginMutation();
  const [rootPath, setRootPath] = useState("");
  const [preview, setPreview] = useState<PluginWorkspacePreview | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const current = useRef<PluginWorkspacePreview | null>(null);
  const blocked = busy || offline || submitted;
  const workspace = target.workspaceName || t("management.workspace");
  const destination = rootPath ? `${workspace} / ${rootPath}` : workspace;
  const invalidate = (changed: boolean) => {
    current.current = null;
    setPreview(null);
    setStale(changed);
  };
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

  useEffect(() => {
    if (!preview) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, target.session]);
    const expire = () => {
      if (current.current === preview) {
        current.current = null;
        setPreview(null);
        setStale(true);
      }
    };
    const timeout = setTimeout(expire, Math.max(0, preview.expiresAt - Date.now()));
    const prefix = preview.rootPath ? `${preview.rootPath}/` : "";
    if (offline || signal.aborted) expire();
    else if (target.api.watchWorkspaceFiles)
      void (async () => {
        try {
          for await (const event of target.api.watchWorkspaceFiles(target.workspaceId, undefined, signal)) {
            if (signal.aborted) return;
            if (
              !prefix ||
              !event.paths?.length ||
              event.paths.some((path) => path === preview.rootPath || path.startsWith(prefix))
            ) {
              expire();
              return;
            }
          }
        } catch {
          if (!signal.aborted) expire();
        }
      })();
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [preview, offline, target.api, target.session, target.workspaceId]);

  useEffect(
    () => () => {
      current.current = null;
    },
    [],
  );

  if (!operations.length || !target.operator || run.status !== "succeeded" || run.diagnostic || run.patchStatus)
    return null;

  const previewBatch = () =>
    void perform(async () => {
      invalidate(false);
      setTreeOpen(false);
      const next = await target.api.reviewWorkspaceBatch(
        target.workspaceId,
        { runId: run.runId, rootPath },
        target.session,
      );
      if (target.session.aborted) return;
      current.current = next;
      setPreview(next);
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
    clearFailure();
    invalidate(false);
    setTreeOpen(false);
  };

  const applyBatch = () =>
    void perform(async () => {
      if (!preview) return;
      const confirmed = await overlays.confirm({
        title: t("plugins.applyEdit"),
        body: [destination, t("set.backup.importChanges", { count: preview.changes.length })].join(" · "),
        danger: preview.changes.some((change) => change.type === "delete" || change.type === "replace"),
      });
      if (!confirmed || current.current !== preview) return;
      if (preview.expiresAt <= Date.now() || target.session.aborted) {
        invalidate(true);
        return;
      }
      invalidate(false);
      try {
        await sendPlugin(target, "plugin.workspace.batch.apply", {
          workspaceId: target.workspaceId,
          runId: run.runId,
          handle: preview.handle,
          requestDigest: preview.requestDigest,
        });
        setSubmitted(true);
      } catch (error) {
        if (error instanceof Error && error.message === "outcome_unknown") setSubmitted(true);
        throw error;
      } finally {
        refresh();
      }
    });

  return (
    <div className="plugin-stack plugin-workspace-batch">
      {!preview && !submitted ? (
        <>
          <strong>{t("spec.workingCopy")}</strong>
          <div className="plugin-line plugin-workspace-picker">
            <label className="plugin-grow">
              {t("create.ws.path")}
              <input
                className="input"
                value={rootPath}
                disabled={blocked}
                onChange={(event) => chooseRoot(event.target.value)}
                placeholder={workspace}
                aria-label={t("create.ws.path")}
                dir="ltr"
              />
            </label>
            <button
              type="button"
              className="btn sm"
              disabled={blocked || treeBusy}
              onClick={openTree}
              aria-expanded={treeOpen}
            >
              {treeBusy ? t("common.loading") : t("dir.browseFolders")}
            </button>
            <button type="button" className="btn sm primary" disabled={blocked || treeBusy} onClick={previewBatch}>
              {t("plugins.changeReview")}
            </button>
          </div>
        </>
      ) : null}
      {treeOpen ? (
        <div className="plugin-workspace-tree" role="tree" aria-label={t("management.workspace")}>
          {directories.map((path) => (
            <button
              key={path || "."}
              type="button"
              className="btn sm"
              role="treeitem"
              disabled={blocked}
              aria-selected={rootPath === path}
              onClick={() => chooseRoot(path)}
              dir="ltr"
            >
              {path || workspace}
            </button>
          ))}
        </div>
      ) : null}
      {treeFailure ? (
        <span className="plugin-warning" role="status">
          {t("plugins.unavailable")}
        </span>
      ) : null}
      {submitted && !failure ? <span role="status">{t("plugins.applying")}</span> : null}
      {!preview && !submitted ? (
        <div className="plugin-stack plugin-entry">
          {operations.map((operation, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed ordered plan can edit the same path more than once.
            <div className="plugin-line" key={`${i}-${operation.type}-${operationPath(operation)}`}>
              <span>
                {t(operation.type === "create" && operation.kind === "dir" ? "files.newFolder" : verbs[operation.type])}
              </span>
              <code dir="ltr">{operationPath(operation)}</code>
            </div>
          ))}
        </div>
      ) : null}
      {preview ? (
        <div className="plugin-preview plugin-stack">
          <div className="plugin-line">
            <strong className="plugin-grow" dir="auto">
              {destination}
            </strong>
            <span className="plugin-caption">{t("set.backup.importChanges", { count: preview.changes.length })}</span>
            <button type="button" className="btn xs" disabled={blocked} onClick={() => chooseRoot(rootPath)}>
              {t("wizard.back")}
            </button>
          </div>
          {preview.changes.map((change, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: repeated changes in one immutable preview need distinct identities.
            <div className="plugin-stack" key={`${i}-${change.type}-${change.path}`}>
              <div className="plugin-line">
                <strong>
                  {t(change.type === "create" && change.after === undefined ? "files.newFolder" : verbs[change.type])}
                </strong>
                <code className="plugin-grow" dir="ltr">
                  {change.type === "rename" ? `${change.path} → ${change.to}` : change.path}
                </code>
              </div>
              {change.before !== undefined || change.after !== undefined ? (
                <>
                  <PluginDiff before={change.before ?? ""} after={change.after ?? ""} />
                  <Disclosure summary={t("plugins.selectedText")} variant="card">
                    {change.before !== undefined ? (
                      <>
                        <span className="plugin-caption">{t("genui.kit.before")}</span>
                        <pre dir="ltr" className="plugin-source">
                          {change.before}
                        </pre>
                      </>
                    ) : null}
                    {change.after !== undefined ? (
                      <>
                        <span className="plugin-caption">{t("genui.kit.after")}</span>
                        <pre dir="ltr" className="plugin-source">
                          {change.after}
                        </pre>
                      </>
                    ) : null}
                  </Disclosure>
                </>
              ) : null}
            </div>
          ))}
          <button type="button" className="btn sm primary" disabled={blocked} onClick={applyBatch}>
            {t("plugins.applyEdit")}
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
