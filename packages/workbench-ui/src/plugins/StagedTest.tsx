import type { PluginTask, PluginTaskReview } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";

const issueLabel = {
  compile: "plugins.testCompile",
  dependencies: "plugins.testDependencies",
  isolation: "plugins.testIsolation",
  timeout: "plugins.testTimeout",
} as const;

export function StagedTest({
  runId,
  task,
  target,
  refresh,
}: {
  runId: string;
  task: PluginTask;
  target: PluginTarget;
  refresh: () => void;
}) {
  const t = useT();
  const host = useHostStore();
  const [review, setReview] = useState<PluginTaskReview | null>(null);
  const [expired, setExpired] = useState(false);
  const { perform, failure, busy } = usePluginMutation();
  useEffect(() => {
    if (!review) return;
    const timer = setTimeout(
      () => {
        setReview(null);
        setExpired(true);
      },
      Math.max(0, Math.min(300000, review.expiresAt - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [review]);
  useEffect(() => {
    if (!target.online || target.session.aborted || (task.status !== "passed" && task.status !== "failed")) return;
    // Observe the shared workspace feed only while a result is visible.
    // Even an edit with identical line counts can invalidate a snapshot.
    const address = target.address;
    const release = host.watchWorkspaceChanges?.(address);
    let last = host.getState().changesByWorkspace[address]?.updatedAt;
    const unsubscribe = host.subscribe(() => {
      const entry = host.getState().changesByWorkspace[address];
      if (!entry || entry.updatedAt === last || entry.pending || entry.refreshing || entry.error) return;
      last = entry.updatedAt;
      if (!target.session.aborted) refresh();
    });
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      unsubscribe();
      release?.();
    };
  }, [host, target.address, target.online, target.session, task.status, refresh]);
  if (task.status !== "available") {
    const stale = task.status === "stale";
    const finished = task.status === "passed" || task.status === "failed";
    return (
      <div className="plugin-line" role="status">
        <strong className={task.status === "passed" ? "" : "plugin-warning"}>
          {t(
            stale
              ? "plugins.testStale"
              : task.status === "passed"
                ? "plugins.testPassed"
                : task.status === "failed"
                  ? "plugins.testFailed"
                  : task.status === "unavailable" && task.issue
                    ? issueLabel[task.issue]
                    : "plugins.testUnavailable",
          )}
        </strong>
        <code className="plugin-caption" title={task.snapshot}>
          {task.snapshot.slice(0, 12)}
        </code>
        {finished ? (
          <button type="button" className="btn xs" onClick={refresh}>
            {t("right.refresh")}
          </button>
        ) : null}
      </div>
    );
  }
  const { workspaceId } = target;
  return (
    <div className="plugin-stack plugin-review">
      {review ? (
        <>
          <strong>{t("plugins.testSeparate")}</strong>
          <span className="plugin-caption">{t("plugins.testLimits")}</span>
          {[review.subject, review.test, ...(review.helpers ?? [])].map((file) => (
            <div className="plugin-stack" key={file.path}>
              <div className="plugin-line">
                <bdi className="plugin-grow">{file.path}</bdi>
                <code className="plugin-caption" title={file.version}>
                  {file.version.slice(0, 12)}
                </code>
              </div>
              <pre className="plugin-source" dir="ltr">
                {file.text}
              </pre>
            </div>
          ))}
          <div className="plugin-line">
            <button type="button" className="btn sm" disabled={busy} onClick={() => setReview(null)}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn sm primary"
              disabled={busy || !target.online}
              onClick={() =>
                void perform(async () => {
                  const { handle, requestDigest } = review;
                  try {
                    await sendPlugin(target, "plugin.task.start", { workspaceId, runId, handle, requestDigest });
                  } finally {
                    setReview(null);
                    refresh();
                  }
                })
              }
            >
              {t("plugins.testStart")}
            </button>
            <code className="plugin-caption" title={review.snapshot}>
              {review.snapshot.slice(0, 12)}
            </code>
          </div>
        </>
      ) : (
        <div className="plugin-line">
          <button
            type="button"
            className="btn sm"
            disabled={busy || !target.online}
            onClick={() =>
              void perform(async () => {
                setExpired(false);
                const next = await target.api.reviewTest(workspaceId, runId, target.session);
                if (!target.session.aborted) setReview(next);
              })
            }
          >
            {busy ? <span className="spin" /> : null}
            {t("plugins.testReview")}
          </button>
        </div>
      )}
      {failure || expired ? (
        <span role="status" className="plugin-warning">
          {t("plugins.selectedFailed")}
        </span>
      ) : null}
    </div>
  );
}
