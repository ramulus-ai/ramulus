import {
  acceptsOperationResult,
  type PluginFrame,
  type PluginInstallation,
  type PluginNode,
  type PluginOperation,
  type PluginRun,
  pluginPageContent,
  pluginPageFallback,
  remotePluginInstallation,
  remotePluginRun,
  storeRanking,
  storeRankingRun,
} from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type T, useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { remotePluginBuild, storeBuild } from "./channel.ts";
import {
  invalidatesSharedPanel,
  type PluginTarget,
  sendPlugin,
  usePluginMutation,
  usePluginProjection,
} from "./connection.ts";
import { ModelOutcome, ModelReview } from "./ModelReview.tsx";
import { InlineAnnotation, type OpenPanelAction, type PanelLinks, panelLinks } from "./PanelLinks.tsx";

export type { OpenPanelAction } from "./PanelLinks.tsx";

import { PluginDiff } from "./PluginDiff.tsx";
import { PluginPage } from "./PluginPage.tsx";
import { GitDelivery } from "./PullDraft.tsx";
import type { PageLoader } from "./page-program.ts";
import { pluginProblemMessage } from "./problem.ts";
import { StagedTest } from "./StagedTest.tsx";
import { WorkspaceBatchReview } from "./WorkspaceBatchReview.tsx";
import "./plugins.css";

export function pluginTitle(t: T, origin: string, title: string) {
  return origin === "builtin" && title === "plugins.ranking" ? t("plugins.ranking") : title;
}
export function PluginProblem({
  reason,
  refresh,
  retryAt,
}: {
  reason: string;
  refresh?: (() => void) | undefined;
  retryAt?: number | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const message =
    reason === "host_cooldown" && retryAt
      ? t("plugins.hostCooldownUntil", {
          time: new Intl.DateTimeFormat(locale, { timeStyle: "medium" }).format(Math.ceil(retryAt / 1000) * 1000),
        })
      : t(pluginProblemMessage(reason));
  return (
    <div className="plugin-line plugin-warning plugin-problem" role="status">
      <span className="plugin-grow">{message}</span>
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

type DraftPage = { selected: string } | { disabled: boolean; open: (key: string) => void };

interface ViewOptions {
  draftPage?: DraftPage | undefined;
  pageSession?: AbortSignal | undefined;
  loadProgram?: PageLoader | undefined;
  links?: PanelLinks;
  frame: PluginFrame;
  builtin: boolean;
  disabled: boolean;
  onInput: (event: string, value?: string | boolean) => void;
}

/** Only schema-validated data reaches this tree. Labels are text and never markup,
 * URLs, UI commands, arbitrary translation keys or selectors. */
export function PluginView({
  frame,
  builtin,
  disabled,
  onInput,
  links,
  pageSession,
  loadProgram,
  draftPage,
}: ViewOptions) {
  const t = useT();
  const locale = useLocale();
  const number = new Intl.NumberFormat(locale);
  const area = (key: string) =>
    key === "all" ? t("changes.allShort") : key === "staged" ? t("changes.staged") : t("changes.unstaged");
  let pageIndex = 0;
  const children = (items: readonly PluginNode[]) => {
    // Unscaled meters in one group compare with each other. Explicit scales stay independent.
    const peak = items.reduce(
      (max, item) => (item.kind === "meter" && item.max === undefined ? Math.max(max, item.value) : max),
      0,
    );
    return items.map((item) => node(item, peak || 1));
  };
  const node = (item: PluginNode, peak = 1): ReactNode => {
    switch (item.kind) {
      case "panel":
      case "stack":
      case "list":
        return (
          <div className="plugin-stack" key={item.key}>
            {children(item.children)}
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
      case "svg":
        if (storeBuild || builtin)
          return (
            <span key={item.key} dir="auto">
              {item["aria-label"]}
            </span>
          );
        return (
          <svg
            key={item.key}
            className="plugin-drawing"
            viewBox={`0 0 ${item.width} ${item.height}`}
            role="img"
            aria-label={item["aria-label"]}
          >
            <title>{item["aria-label"]}</title>
            {keyed(item.shapes).map(({ key, value: s }) => {
              if (s.kind === "line")
                return (
                  <line
                    key={key}
                    x1={s.x1}
                    y1={s.y1}
                    x2={s.x2}
                    y2={s.y2}
                    stroke="currentColor"
                    strokeWidth={s.strokeWidth ?? 2}
                    strokeLinecap="round"
                    data-tone={s.stroke ?? "info"}
                  />
                );
              if (s.kind === "rect")
                return (
                  <rect
                    key={key}
                    x={s.x}
                    y={s.y}
                    width={s.width}
                    height={s.height}
                    rx={s.rx}
                    fill="currentColor"
                    data-tone={s.fill ?? "info"}
                  />
                );
              return <circle key={key} cx={s.cx} cy={s.cy} r={s.r} fill="currentColor" data-tone={s.fill ?? "info"} />;
            })}
          </svg>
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
              <span style={{ width: `${100 * Math.min(1, item.value / (item.max ?? peak))}%` }} />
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
      case "annotation":
        return (
          <InlineAnnotation
            key={JSON.stringify([frame.instance, frame.generation, item.key, item.line, item.excerpt, item.actionId])}
            item={item}
            disabled={disabled}
            links={links}
          />
        );
      case "actionLink": {
        const link = links?.(item.actionId, false);
        return (
          <div className="plugin-line" key={item.key}>
            <bdi>{item.label}</bdi>
            <button type="button" className="btn sm" disabled={disabled || !link} onClick={() => link?.show()}>
              {t("plugins.openAction", { action: item.actionId })}
            </button>
          </div>
        );
      }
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
      case "webView": {
        if (storeBuild || builtin) return node(pluginPageFallback(item));
        // Keys need only be unique among siblings. Match one selected
        // page in the new frame even when two panels reuse the same key.
        const id = JSON.stringify([pageIndex++, item.key]);
        const request = draftPage && "open" in draftPage && "program" in item && item.program ? draftPage : undefined;
        const grid = "sections" in item && item.layout === "grid";
        const session = !disabled && frame.offlinePage ? pageSession : undefined;
        if (!session && !grid) return node(pluginPageFallback(item));
        return (
          <PluginPage
            key={JSON.stringify([frame.instance, frame.generation, frame.revision, item.key])}
            page={item}
            initiallyOpen={!!draftPage && "selected" in draftPage && draftPage.selected === id && frame.revision === 1}
            requestSample={request ? () => request.open(id) : undefined}
            sampleBusy={!!request?.disabled}
            loadProgram={loadProgram}
            links={disabled ? undefined : links}
            session={session}
            fallback={
              grid ? (
                <div className="plugin-page-grid">
                  {item.sections.map((part) => (
                    <section className="plugin-stack" key={part.key}>
                      <strong dir="auto">{part.title}</strong>
                      {children(part.children)}
                    </section>
                  ))}
                </div>
              ) : (
                node(pluginPageContent(item))
              )
            }
          />
        );
      }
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
  draftPage,
  links,
  inputVisible = false,
  operation,
  delegate = false,
  run,
  target,
  offline,
  refresh,
}: {
  run: PluginRun;
  draftPage?: DraftPage | undefined;
  links?: PanelLinks;
  inputVisible?: boolean;
  operation?: PluginOperation | undefined;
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
  const patch = run.suggestion;
  const stage = run.patchStatus === "applied" && !run.patchTarget ? patch?.stage : undefined;
  const approval = stage ?? (!run.patchStatus ? patch?.approval : undefined);
  const staging = run.patchTarget === "index";
  const statusLabel =
    run.patchStatus === "applied"
      ? staging
        ? "plugins.stageApplied"
        : "plugins.editApplied"
      : run.patchStatus === "declined"
        ? staging
          ? "plugins.stageDeclined"
          : "plugins.editDeclined"
        : run.patchStatus === "unknown"
          ? staging
            ? "plugins.stageUnknown"
            : "plugins.unknown"
          : "plugins.suggestion";
  const builtin = run.installationId === "builtin-changes-ranking";
  // Both ranking surfaces can start a fresh run. Rereading an expired result cannot recover it.
  const retryRead = builtin ? undefined : refresh;
  if (!storeBuild && run.push) {
    if (
      !target.operator ||
      target.remoteName ||
      run.workspaceId !== target.workspaceId ||
      run.mode !== "read" ||
      run.pull ||
      run.task ||
      run.model ||
      run.suggestion ||
      run.workspacePlan ||
      run.patchStatus ||
      frame ||
      builtin
    )
      return <PluginProblem reason="permission_denied" />;
    // Delivery is independent of script execution. A pending or uncertain
    // external write has no cancel/replay action, even if the script stopped.
    if (run.push.status !== "available" && run.push.status !== "declined")
      return <GitDelivery key={run.runId} run={run} target={target} refresh={refresh} offline={offline} />;
  }
  if (
    !storeBuild &&
    target.operator &&
    run.model &&
    run.model.status !== "available" &&
    run.model.status !== "received" &&
    run.model.status !== "sending"
  )
    return run.model.status === "completed" ? (
      <ModelOutcome {...run.model} />
    ) : (
      <ModelOutcome status={run.model.status} />
    );
  if (!storeBuild && !patch && run.patchStatus === "unknown")
    return (
      <strong role="status" className="plugin-warning">
        {t(staging ? "plugins.stageUnknown" : "plugins.batchUnknown")}
      </strong>
    );
  if (run.diagnostic && !frame)
    return (
      <PluginProblem
        reason={run.diagnostic.code}
        retryAt={run.diagnostic.retryAt}
        refresh={timedOut(run) || run.diagnostic.code === "host_cooldown" ? undefined : retryRead}
      />
    );
  if (run.patchStatus === "applying")
    return (
      <div className="plugin-line" role="status">
        <span className="spin" />
        {t(staging ? "plugins.stageApplying" : "plugins.applying")}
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
  if (operation?.kind === "json" && run.status === "succeeded") {
    const value = run.result;
    if (!acceptsOperationResult(operation, value))
      return <PluginProblem reason="incompatible_contract" refresh={refresh} />;
    const display =
      typeof value === "number"
        ? value.toLocaleString(locale, { maximumSignificantDigits: 17 })
        : typeof value === "boolean"
          ? t(value ? "question.yes" : "question.no")
          : value;
    return (
      <div role="status" className="plugin-line">
        <code dir="ltr">{operation.field.join(".")}</code>
        <strong dir="auto">{display}</strong>
      </div>
    );
  }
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
          draftPage={draftPage}
          builtin={builtin}
          disabled={busy || offline || run.status === "running" || run.status === "queued"}
          onInput={onInput}
          loadProgram={
            storeBuild || builtin ? undefined : (signal) => target.api.pageProgram(target.workspaceId, frame, signal)
          }
          pageSession={
            run.mode === "sample" &&
            run.status === "succeeded" &&
            run.actionId === "open" &&
            frame.instance === run.runId &&
            frame.generation === run.generation &&
            target.operator &&
            target.online &&
            run.workspaceId === target.workspaceId
              ? target.session
              : undefined
          }
          links={links}
        />
      ) : (
        <>
          {run.sampleInput !== undefined ? (
            <>
              {!inputVisible ? (
                <>
                  <span className="plugin-caption">{t("composer.ctx.input")}</span>
                  <pre className="plugin-source">{JSON.stringify(run.sampleInput, null, 2)}</pre>
                </>
              ) : null}
              <span className="plugin-caption">{t("composer.ctx.output")}</span>
            </>
          ) : null}
          {run.pull || run.push || run.task || run.model || run.workspacePlan ? (
            <Disclosure summary={t("composer.ctx.output")}>
              <pre className="plugin-source">{JSON.stringify(run.result, null, 2)}</pre>
            </Disclosure>
          ) : inputVisible && typeof run.result === "string" ? (
            <pre className="plugin-source" dir="auto">
              {run.result || t("plugins.emptyText")}
            </pre>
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
      {!storeBuild && (run.pull || run.push) && target.operator ? (
        <GitDelivery key={run.runId} run={run} target={target} refresh={refresh} offline={offline} />
      ) : null}
      {!storeBuild && run.task && target.operator ? (
        <StagedTest key={run.runId} runId={run.runId} task={run.task} target={target} refresh={refresh} />
      ) : null}
      {!storeBuild && !patch && run.patchStatus ? (
        <strong role="status" className={run.patchStatus === "applied" ? "" : "plugin-warning"}>
          {t(statusLabel)}
        </strong>
      ) : null}
      {run.suggestion ? (
        <div className="plugin-stack plugin-preview">
          <strong
            role="status"
            className={run.patchStatus === "declined" || run.patchStatus === "unknown" ? "plugin-warning" : ""}
          >
            {t(statusLabel)}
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
          run.mode === "read" &&
          run.status === "succeeded" &&
          !run.diagnostic ? (
            <button
              type="button"
              className="btn sm primary"
              disabled={busy || offline}
              onClick={() =>
                void perform(async () => {
                  const title = t(stage ? "plugins.stageEdit" : "plugins.applyEdit");
                  if (
                    !(await overlays.confirm({
                      title,
                      body: stage
                        ? [patch.path, stage.branch, stage.head?.slice(0, 12), t("plugins.stageApproval")]
                            .filter(Boolean)
                            .join(" · ")
                        : [patch.path, t("plugins.editApproval"), approval.requestDigest.slice(0, 12)].join(" · "),
                      danger: true,
                    }))
                  )
                    return;
                  await sendPlugin(target, stage ? "plugin.git.stage" : "plugin.patch.apply", {
                    workspaceId: target.workspaceId,
                    runId: run.runId,
                    handle: approval.handle,
                    requestDigest: approval.requestDigest,
                  });
                  refresh();
                })
              }
            >
              {t(stage ? "plugins.stageEdit" : "plugins.applyEdit")}
            </button>
          ) : null}
        </div>
      ) : null}
      {!storeBuild && run.mode === "read" && run.workspacePlan && target.operator ? (
        <WorkspaceBatchReview key={run.runId} target={target} run={run} offline={offline} refresh={refresh} />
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
      {failure ? <PluginProblem reason={failure} refresh={retryRead} /> : null}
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
        !run.push &&
        !run.task &&
        !run.suggestion &&
        !run.workspacePlan &&
        !run.patchStatus &&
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

export type ActionOutcome = "success" | "failed" | "timeout";

// Fetching a finished run again cannot restart it. Only the action's own
// submit button knows the current input and which approvals must be renewed.
function timedOut(run: PluginRun) {
  return run.status === "failed" && run.diagnostic?.code === "runner_timeout" && !run.frame;
}

export function PluginRunView({
  catalogOffline = false,
  renderSample,
  openPanelAction,
  onResult,
  operation,
  measurement,
  target,
  runId,
  delegate = false,
  installed,
}: {
  target: PluginTarget;
  runId: string;
  delegate?: boolean;
  operation?: PluginOperation | undefined;
  installed?: PluginInstallation;
  measurement?: string;
  openPanelAction?: OpenPanelAction | undefined;
  onResult?: ((id: string, result: ActionOutcome) => void) | undefined;
  catalogOffline?: boolean;
  renderSample?: ((run: PluginRun) => ReactNode) | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const run = await target.api.run(target.workspaceId, runId, signal);
      return { run, seq: run.seq ?? 0, target };
    },
    [target, runId],
  );
  // A result check can mark the snapshot stale and emit a run event.
  // Its response already includes every change up to the returned cursor.
  const {
    data: snapshot,
    offline: interrupted,
    readFailure,
    refresh,
  } = usePluginProjection(target, runId, load, (updates, current) => {
    if (remotePluginBuild && installed?.origin === "private" && invalidatesSharedPanel(updates)) return "retire";
    const { events } = updates;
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
  // Reconnection creates a new target. Wait for a fresh Host read before
  // accepting input on a previously displayed ranking.
  const data = snapshot?.target === target ? snapshot.run : undefined;
  const offline = interrupted || catalogOffline;
  useEffect(() => {
    if (!onResult) return;
    if (offline) onResult(runId, "failed");
    else if (data && data.status !== "queued" && data.status !== "running")
      onResult(
        runId,
        data.status === "succeeded" && !data.diagnostic ? "success" : timedOut(data) ? "timeout" : "failed",
      );
  }, [onResult, runId, data, offline]);
  const prior = snapshot?.run;
  if (
    offline &&
    !readFailure &&
    prior?.frame &&
    !prior.diagnostic &&
    installed?.status === "active" &&
    installed.generation === prior.generation &&
    storeRanking(installed, target.workspaceId) &&
    storeRankingRun(prior, target.workspaceId, runId)
  )
    return (
      <div className="plugin-stack">
        <span className="plugin-caption" role="status">
          {t("plugins.offlineRanking")}
        </span>
        <PluginView frame={prior.frame} builtin disabled onInput={() => {}} />
      </div>
    );
  if (
    storeBuild &&
    data &&
    !offline &&
    (installed?.origin === "private" || data.installationId !== "builtin-changes-ranking")
  ) {
    if (
      !remotePluginBuild ||
      !installed ||
      !remotePluginInstallation(installed, target.workspaceId) ||
      data.installationId !== installed.installationId ||
      data.generation !== installed.generation ||
      !remotePluginRun(data, target.workspaceId, runId)
    )
      return <PluginProblem reason="scope_changed" />;
    if (data.diagnostic) return <PluginProblem reason={data.diagnostic.code} retryAt={data.diagnostic.retryAt} />;
    if (data.frame) return <PluginView frame={data.frame} builtin={false} disabled onInput={() => {}} />;
    if (data.status === "queued" || data.status === "running") return <span role="status">{t("common.loading")}</span>;
    return <PluginProblem reason="unavailable" />;
  }
  if (!storeBuild && measurement && data && !offline) {
    if (
      data.runId !== runId ||
      data.workspaceId !== target.workspaceId ||
      data.installationId !== installed?.installationId ||
      data.generation !== installed?.generation ||
      data.mode !== "read" ||
      data.actionId !== measurement ||
      data.frame ||
      data.model ||
      data.pull ||
      data.push ||
      data.task ||
      data.suggestion ||
      data.workspacePlan ||
      data.patchStatus
    )
      return <PluginProblem reason="scope_changed" />;
    if (data.diagnostic)
      return <PluginProblem reason={data.diagnostic.code} retryAt={data.diagnostic.retryAt} refresh={refresh} />;
    if (data.status === "succeeded")
      return typeof data.result === "number" &&
        Number.isInteger(data.result) &&
        data.result >= 1 &&
        data.result <= 65535 ? (
        <strong role="status" className="num">
          {data.result.toLocaleString(locale)}
        </strong>
      ) : (
        <PluginProblem reason="incompatible_contract" />
      );
  }
  // A global draft may have been built in another workspace. Keep this
  // session's new sample local to the card that requested it.
  if (!storeBuild && renderSample && !installed && !offline && data?.runId === runId && data.mode === "sample") {
    const sample = renderSample(data);
    if (sample) return sample;
  }
  return (
    <div className="plugin-stack">
      {offline ? (
        <PluginProblem
          reason={readFailure ?? "offline"}
          refresh={target.online && installed?.origin !== "builtin" ? refresh : undefined}
        />
      ) : null}
      {data && !offline ? (
        <RunDisplay
          links={panelLinks(target, data, installed, openPanelAction)}
          inputVisible={installed?.entry === "script"}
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
