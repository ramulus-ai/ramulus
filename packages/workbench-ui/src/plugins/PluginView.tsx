import type { PluginFrame, PluginInstallation, PluginNode, PluginRun } from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type T, useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { storeBuild } from "./channel.ts";
import { type PluginTarget, sendPlugin, usePluginMutation, usePluginProjection } from "./connection.ts";
import { ModelOutcome, ModelReview } from "./ModelReview.tsx";
import { PluginDiff } from "./PluginDiff.tsx";
import { PullDraft } from "./PullDraft.tsx";
import { pluginProblemMessage } from "./problem.ts";
import { StagedTest } from "./StagedTest.tsx";
import { WorkspaceBatchReview } from "./WorkspaceBatchReview.tsx";
import "./plugins.css";

export function pluginTitle(t: T, origin: string, title: string) {
  return origin === "builtin" && title === "plugins.ranking" ? t("plugins.ranking") : title;
}
export function PluginProblem({ reason, refresh }: { reason: string; refresh?: () => void }) {
  const t = useT();
  return (
    <div className="plugin-line plugin-warning plugin-problem" role="status">
      <span className="plugin-grow">{t(pluginProblemMessage(reason))}</span>
      {refresh ? (
        <button type="button" className="btn xs" onClick={refresh}>
          {t("right.refresh")}
        </button>
      ) : null}
    </div>
  );
}

function keyed<T>(items: T[]) {
  const seen = new Map<string, number>();
  return items.map((value) => {
    const raw = JSON.stringify(value);
    const ordinal = seen.get(raw) ?? 0;
    seen.set(raw, ordinal + 1);
    return { key: `${ordinal}:${raw}`, value };
  });
}

interface ViewOptions {
  frame: PluginFrame;
  builtin: boolean;
  disabled: boolean;
  onInput: (event: string, value?: string | boolean) => void;
}

/** Only schema-validated data reaches this tree. Labels are text and never markup,
 * URLs, UI commands, arbitrary translation keys or selectors. */
export function PluginView({ frame, builtin, disabled, onInput }: ViewOptions) {
  const t = useT();
  const locale = useLocale();
  const number = new Intl.NumberFormat(locale);
  const area = (key: string) =>
    key === "all" ? t("changes.allShort") : key === "staged" ? t("changes.staged") : t("changes.unstaged");
  const node = (item: PluginNode): ReactNode => {
    switch (item.kind) {
      case "panel":
      case "stack":
      case "list":
        return (
          <div className="plugin-stack" key={item.key}>
            {item.children.map(node)}
          </div>
        );
      case "text":
        return (
          <span key={item.key} dir="auto">
            {item.text}
          </span>
        );
      case "badge":
        return (
          <span key={item.key} className="orch-pill" data-tone={item.tone}>
            {item.label}
          </span>
        );
      case "notice":
        return (
          <div key={item.key} className="notice" data-tone={item.tone}>
            {item.text}
          </div>
        );
      case "meter":
        return (
          <div key={item.key} className="plugin-meter">
            <div className="plugin-line">
              <bdi>{item.label}</bdi>
              {item.area ? <span className="plugin-caption">{area(item.area)}</span> : null}
              <strong className="num">{number.format(item.value)}</strong>
            </div>
            <span className="plugin-bar" aria-hidden="true">
              <span style={{ width: `${Math.min(100, (100 * item.value) / (item.max ?? (item.value || 1)))}%` }} />
            </span>
          </div>
        );
      case "toggle": {
        const label = builtin && item.label === "plugins.includeTests" ? t("plugins.includeTests") : item.label;
        return (
          <div className="plugin-line" key={item.key}>
            <button
              type="button"
              className={`switch${item.checked ? " on" : ""}`}
              role="switch"
              aria-checked={item.checked}
              aria-label={label}
              disabled={disabled}
              onClick={() => onInput(item.event, !item.checked)}
            />
            <span dir="auto">{label}</span>
          </div>
        );
      }
      case "select":
        return (
          <div className="plugin-line" key={item.key}>
            <span>{item.label}</span>
            {item.options.map((option) => (
              <button
                className={option.key === item.value ? "btn xs primary" : "btn xs"}
                key={option.key}
                type="button"
                disabled={disabled}
                aria-pressed={option.key === item.value}
                onClick={() => onInput(item.event, option.key)}
              >
                {["all", "staged", "unstaged"].includes(option.key) && option.label === option.key
                  ? area(option.key)
                  : option.label}
              </button>
            ))}
          </div>
        );
      case "button":
        return (
          <button
            key={item.key}
            type="button"
            className="btn sm"
            disabled={disabled}
            onClick={() => onInput(item.event)}
          >
            {item.label}
          </button>
        );
      case "input":
        return (
          <form
            className="plugin-line"
            key={item.event}
            onSubmit={(e) => {
              e.preventDefault();
              const value = new FormData(e.currentTarget).get("value");
              if (typeof value === "string") onInput(item.event, value);
            }}
          >
            <label>
              {item.label}
              <input className="input" name="value" disabled={disabled} maxLength={16384} defaultValue={item.value} />
            </label>
            <button className="btn sm" disabled={disabled} type="submit">
              {t("common.confirm")}
            </button>
          </form>
        );
      case "progress":
        return (
          <label key={item.key}>
            {item.label}
            <progress max={1} value={item.value} />
          </label>
        );
      case "table":
        return (
          <div key={item.key} className="plugin-table">
            <table>
              <thead>
                <tr>
                  {keyed(item.columns).map(({ value: c, key }) => (
                    <th key={key}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {keyed(item.rows).map(({ value: row, key }) => (
                  <tr key={key}>
                    {keyed(row).map(({ value: c, key: cellKey }) => (
                      <td key={cellKey}>{c}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "diff":
        return (
          <div key={item.key}>
            <pre>
              <del>{item.before}</del>
            </pre>
            <pre>
              <ins>{item.after}</ins>
            </pre>
          </div>
        );
    }
  };
  return <div className="plugin-frame">{node(frame.root)}</div>;
}

export function RunDisplay({
  operation = false,
  delegate = false,
  run,
  target,
  offline,
  refresh,
}: {
  run: PluginRun;
  operation?: boolean;
  delegate?: boolean;
  target: PluginTarget;
  offline: boolean;
  refresh: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const { busy, failure, perform } = usePluginMutation();
  const overlays = useOverlays();
  const frame = run.frame;
  const approval = run.suggestion?.approval;
  const patch = run.suggestion;
  const builtin = run.installationId === "builtin-changes-ranking";
  if (
    !storeBuild &&
    target.operator &&
    run.model &&
    run.model.status !== "available" &&
    run.model.status !== "received" &&
    run.model.status !== "sending"
  )
    return run.model.status === "completed" && run.model.usage ? (
      <ModelOutcome status={run.model.status} usage={run.model.usage} />
    ) : (
      <ModelOutcome status={run.model.status} />
    );
  if (run.diagnostic && !frame) return <PluginProblem reason={run.diagnostic.code} refresh={refresh} />;
  if (run.patchStatus === "applying")
    return (
      <div className="plugin-line" role="status">
        <span className="spin" />
        {t("plugins.applying")}
      </div>
    );
  if (run.status === "cancelled") return <span>{t("plans.status.cancelled")}</span>;
  const sending = !storeBuild && run.model?.status === "sending";
  if (sending || (!frame && run.status !== "succeeded" && run.pull?.status !== "submitting"))
    return (
      <>
        {frame ? <PluginView frame={frame} builtin={builtin} disabled onInput={() => {}} /> : null}
        <div className="plugin-line" role="status">
          <span className="spin" />
          {sending ? (
            <span className="plugin-grow">
              {run.progress?.phase === "delivering" && run.progress.completed !== undefined
                ? t("plugins.modelReceiving", { bytes: run.progress.completed })
                : t("plugins.modelSending")}
            </span>
          ) : run.progress?.completed !== undefined && run.progress.total !== undefined ? (
            <label className="plugin-line">
              <progress max={run.progress.total} value={run.progress.completed} />
              <span className="num">
                {run.progress.completed.toLocaleString(locale)} / {run.progress.total.toLocaleString(locale)}
              </span>
            </label>
          ) : (
            t(
              run.task?.status === "running"
                ? "plugins.testing"
                : run.task?.status === "checking" || run.task?.status === "rechecking"
                  ? "plugins.testChecking"
                  : "common.loading",
            )
          )}
          <button
            type="button"
            className="btn xs"
            disabled={offline || busy}
            onClick={() =>
              void perform(() =>
                sendPlugin(target, "plugin.cancel", { workspaceId: target.workspaceId, runId: run.runId }),
              )
            }
          >
            {t("common.cancel")}
          </button>
        </div>
        {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
      </>
    );
  if (operation && run.status === "succeeded" && typeof run.result === "boolean")
    return (
      <span role="status" className={run.result ? "plugin-line" : "plugin-warning"}>
        {t(run.result ? "plugins.operationPassed" : "plugins.operationFailed")}
      </span>
    );
  const result = run.result as { rows?: unknown[]; missing?: number; truncated?: number } | undefined;
  const onInput = (event: string, value?: string | boolean) => {
    if (!frame) return;
    const { instance, generation, revision } = frame;
    void perform(async () => {
      await sendPlugin(target, "plugin.input", {
        workspaceId: target.workspaceId,
        instance,
        generation,
        revision,
        event,
        ...(value === undefined ? {} : { value }),
      });
      refresh();
    });
  };
  return (
    <>
      {frame ? (
        <PluginView
          frame={frame}
          builtin={builtin}
          disabled={busy || offline || run.status === "running" || run.status === "queued"}
          onInput={onInput}
        />
      ) : (
        <>
          {run.sampleInput !== undefined ? (
            <>
              <span className="plugin-caption">{t("composer.ctx.input")}</span>
              <pre className="plugin-source">{JSON.stringify(run.sampleInput, null, 2)}</pre>
              <span className="plugin-caption">{t("composer.ctx.output")}</span>
            </>
          ) : null}
          {run.pull || run.task || run.model ? (
            <Disclosure summary={t("composer.ctx.output")}>
              <pre className="plugin-source">{JSON.stringify(run.result, null, 2)}</pre>
            </Disclosure>
          ) : (
            <pre className="plugin-source">{JSON.stringify(run.result, null, 2)}</pre>
          )}
        </>
      )}
      {!storeBuild && run.model && target.operator ? (
        <ModelReview
          key={run.runId}
          delegate={delegate}
          runId={run.runId}
          state={run.model}
          target={target}
          refresh={refresh}
        />
      ) : null}
      {!storeBuild && run.pull && target.operator ? (
        <PullDraft key={run.runId} run={run} target={target} refresh={refresh} />
      ) : null}
      {!storeBuild && run.task && target.operator ? (
        <StagedTest key={run.runId} runId={run.runId} task={run.task} target={target} refresh={refresh} />
      ) : null}
      {run.suggestion ? (
        <div className="plugin-stack plugin-preview">
          <strong role="status">
            {t(
              run.patchStatus === "applied"
                ? "plugins.editApplied"
                : run.patchStatus === "declined"
                  ? "plugins.editDeclined"
                  : run.patchStatus === "unknown"
                    ? "plugins.unknown"
                    : "plugins.suggestion",
            )}
          </strong>
          <bdi>{run.suggestion.path}</bdi>
          <PluginDiff before={run.suggestion.before} after={run.suggestion.after} />
          <Disclosure summary={t("plugins.selectedText")} variant="card">
            <span className="plugin-caption">{t("genui.kit.before")}</span>
            <pre dir="ltr" className="plugin-source">
              {run.suggestion.before}
            </pre>
            <span className="plugin-caption">{t("genui.kit.after")}</span>
            <pre dir="ltr" className="plugin-source">
              {run.suggestion.after}
            </pre>
          </Disclosure>
          {!storeBuild &&
          approval &&
          patch &&
          target.operator &&
          !run.patchStatus &&
          run.mode === "read" &&
          run.status === "succeeded" &&
          !run.diagnostic ? (
            <button
              type="button"
              className="btn sm primary"
              disabled={busy || offline}
              onClick={() =>
                void perform(async () => {
                  const title = t("plugins.applyEdit");
                  if (
                    !(await overlays.confirm({
                      title,
                      body: [patch.path, t("plugins.editApproval"), approval.requestDigest.slice(0, 12)].join(" · "),
                      danger: true,
                    }))
                  )
                    return;
                  await sendPlugin(target, "plugin.patch.apply", {
                    workspaceId: target.workspaceId,
                    runId: run.runId,
                    handle: approval.handle,
                    requestDigest: approval.requestDigest,
                  });
                  refresh();
                })
              }
            >
              {t("plugins.applyEdit")}
            </button>
          ) : null}
        </div>
      ) : null}
      {run.workspacePlan && target.operator ? (
        <WorkspaceBatchReview target={target} run={run} offline={offline} refresh={refresh} />
      ) : null}
      {frame && run.diagnostic ? (
        <span className="plugin-warning" role="status">
          {t(run.diagnostic.code === "state_conflict" ? "plugins.stateChanged" : "plugins.previousFrame")}
        </span>
      ) : null}
      {frame && (run.status === "running" || run.status === "queued") ? (
        <span role="status">{t("common.loading")}</span>
      ) : null}
      {Array.isArray(result?.rows) && !result.rows.length && !result.missing ? (
        <div className="plugin-caption">{t("genui.kit.noChanges")}</div>
      ) : null}
      {typeof result?.missing === "number" && result.missing > 0 ? (
        <span className="plugin-caption">{t("plugins.omitted", { n: result.missing.toLocaleString(locale) })}</span>
      ) : null}
      {typeof result?.truncated === "number" && result.truncated > 0 ? (
        <span className="plugin-caption">{t("plugins.truncated", { n: result.truncated.toLocaleString(locale) })}</span>
      ) : null}
      {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
    </>
  );
}

/** A view read before the catalog changed cannot authorize showing its contents
 * afterwards. Ask for the same run, never invoke the new package or carry over
 * an input handler. The Host may have already withdrawn or expired this frame. */
export function PreviousPluginFrame({
  target,
  runId,
  generation,
  item,
  catalogSeq,
}: {
  target: PluginTarget;
  runId: string;
  generation: number;
  item: PluginInstallation;
  catalogSeq: number;
}) {
  const t = useT();
  const [expired, setExpired] = useState(false);
  // Also bound the display if the event stream stalls. Subsequent updates
  // of this installation never restart the timer for the same old run.
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), 30000);
    return () => clearTimeout(timer);
  }, []);
  const eligible =
    !storeBuild &&
    !expired &&
    item.workspaceId === target.workspaceId &&
    item.origin !== "builtin" &&
    item.status === "active" &&
    !item.unavailable &&
    !!item.actions[0] &&
    !item.unavailableActions?.includes(item.actions[0]) &&
    item.installedGeneration !== undefined &&
    item.installedGeneration <= generation &&
    generation < item.generation;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const run = await target.api.run(target.workspaceId, runId, signal);
      const matches =
        run.workspaceId === target.workspaceId &&
        run.runId === runId &&
        run.installationId === item.installationId &&
        run.generation === generation &&
        run.actionId === item.actions[0] &&
        run.mode === "read" &&
        run.status === "succeeded" &&
        !run.diagnostic &&
        !run.model &&
        !run.pull &&
        !run.task &&
        !run.suggestion &&
        run.frame?.instance === runId &&
        run.frame.generation === generation;
      return { seq: run.seq ?? 0, frame: matches ? run.frame : undefined };
    },
    [target, runId, item.installationId, item.actions, generation],
  );
  const { data, offline } = usePluginProjection(
    eligible ? target : null,
    `previous/${runId}/${item.generation}`,
    load,
    ({ events }, snapshot) => {
      if (
        events.some(
          (e) =>
            (e.type === "plugin.installation.changed" &&
              e.resourceId === item.installationId &&
              e.revision > item.generation) ||
            (e.type === "plugin.access.changed" &&
              (e.status === "revoked" || (e.resourceId === runId && e.status === "expired"))),
        )
      )
        return "retire";
      return events.some((e) => e.seq > snapshot.seq && (e.resourceId === runId || e.type === "plugin.access.changed"));
    },
  );
  if (offline || !data?.frame || !data.seq || data.seq < catalogSeq) return null;
  return (
    <div className="plugin-stack">
      <span className="plugin-caption">{t("plugins.earlierView")}</span>
      <PluginView frame={data.frame} builtin={false} disabled onInput={() => {}} />
    </div>
  );
}

export function PluginRunView({
  operation = false,
  target,
  runId,
  delegate = false,
  installed,
}: {
  target: PluginTarget;
  runId: string;
  delegate?: boolean;
  operation?: boolean;
  installed?: PluginInstallation;
}) {
  const t = useT();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const run = await target.api.run(target.workspaceId, runId, signal);
      return { ...run, seq: run.seq ?? 0 };
    },
    [target, runId],
  );
  // A result check can mark the snapshot stale and emit a run event.
  // Its response already includes every change up to the returned cursor.
  const { data, offline, refresh } = usePluginProjection(target, runId, load, ({ events }, current) => {
    if (
      installed &&
      events.some(
        (e) =>
          e.type === "plugin.installation.changed" &&
          e.resourceId === installed.installationId &&
          e.revision > installed.generation,
      )
    )
      return "retire";
    return events.some(
      (e) =>
        (e.resourceId === runId && e.seq > current.seq) ||
        e.type === "plugin.access.changed" ||
        e.type === "plugin.installation.changed",
    );
  });
  return (
    <div className="plugin-stack">
      {offline ? <PluginProblem reason="offline" refresh={refresh} /> : null}
      {data && !offline ? (
        <RunDisplay
          operation={operation}
          delegate={delegate}
          run={data}
          target={target}
          offline={offline}
          refresh={refresh}
        />
      ) : !offline ? (
        <span role="status">{t("common.loading")}</span>
      ) : null}
    </div>
  );
}
