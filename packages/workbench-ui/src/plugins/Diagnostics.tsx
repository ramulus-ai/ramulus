import {
  PLUGIN_HOME,
  type PluginDetails,
  type PluginRunSummary,
  shortenIdentifier,
  splitHostScope,
  type Workspace,
} from "@ramulus/core";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type T, useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { saveClientFileDetailed } from "../platform-io.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { type PluginTarget, usePluginMutation, usePluginProjection } from "./connection.ts";
import { diagnosticFile, runOutcome } from "./diagnostics.ts";
import { PluginProblem } from "./PluginView.tsx";

function summary(t: T, row: PluginRunSummary) {
  const effect =
    row.effect &&
    t(
      row.effect === "push"
        ? "plugins.pushBranch"
        : row.effect === "pull"
          ? "plugins.pullDraft"
          : row.effect === "test"
            ? "plugins.stagedTest"
            : row.effect === "stage"
              ? "plugins.stageEdit"
              : row.effect === "patch"
                ? "plugins.applyEdit"
                : "plugins.modelReview",
    );
  return [row.mode === "sample" ? t("plugins.sample") : undefined, effect, t(runOutcome(row))]
    .filter(Boolean)
    .join(" · ");
}

function RecentRuns({ rows }: { rows: PluginRunSummary[] }) {
  const t = useT();
  const locale = useLocale();
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  const elapsed = new Intl.NumberFormat(locale, { style: "unit", unit: "millisecond", unitDisplay: "short" });
  return rows.map((run) => (
    <div className="plugin-entry" key={run.runId}>
      <div className="plugin-line">
        <code>{run.actionId}</code>
        <span className="plugin-caption">
          {time.format(run.startedAt)} · {run.digest.slice(0, 8)}
        </span>
      </div>
      <div className={run.outcome === "unknown" || run.status === "outcome_unknown" ? "plugin-warning" : undefined}>
        {summary(t, run)}
      </div>
      {run.trace ? (
        <div className="plugin-line plugin-caption">
          <span>
            {t("plugins.trace")} ·{" "}
            <code dir="ltr" title={run.trace.invocation}>
              {run.trace.invocation.slice(0, 12)}
            </code>
          </span>
          {run.trace.firstResultMs !== undefined ? (
            <span>{t("plugins.firstResult", { time: elapsed.format(run.trace.firstResultMs) })}</span>
          ) : null}
        </div>
      ) : null}
      {run.code ? <code className="plugin-caption">{run.code}</code> : null}
    </div>
  ));
}

export function WorkspaceDataScope({ target, id }: { target: PluginTarget; id?: string }) {
  const t = useT();
  const workspace = target.workspaceName?.trim();
  return (
    <span id={id} className="plugin-caption">
      {workspace ? t("plugins.workspaceDataOnly", { workspace }) : t("plugins.workspaceDataFallback")}
    </span>
  );
}

export function Diagnostics({
  data,
  target,
  workspaces,
  refresh,
  loading,
}: {
  data: PluginDetails;
  target: PluginTarget;
  workspaces?: readonly Pick<Workspace, "id" | "name">[] | undefined;
  refresh: () => void;
  loading: boolean;
}) {
  const t = useT();
  const overlays = useOverlays();
  const [expanded, setExpanded] = useState(false);
  const runs = expanded && !!data.recent;
  const [open, setOpen] = useState(false);
  const [selected, select] = useState<string | null>(null);
  const [version, reload] = useState(0);
  const { installationId, generation, digest } = data.installation;
  // Keep the catalog's client and session. Only a visible, same-Host workspace
  // can override the read address, never the target for installation commands.
  const choices =
    target.workspaceId !== PLUGIN_HOME && target.operator && workspaces?.length
      ? workspaces.filter((ws) => splitHostScope(ws.id).scope === splitHostScope(target.address).scope)
      : [];
  const choice = choices.find((ws) => ws.id === (selected ?? target.address));
  const address = runs || open ? choice?.id : undefined;
  const name = choice?.name ?? (selected ? undefined : target.workspaceName);
  const other = useMemo<PluginTarget | null>(() => {
    if (!selected || !address) return null;
    return {
      ...target,
      id: `${target.id}/diagnostics/${address}`,
      address,
      workspaceName: name,
      workspaceId: splitHostScope(address).rawId,
    };
  }, [selected, address, name, target]);
  const load = useCallback(
    (signal: AbortSignal) => target.api.details(other?.workspaceId ?? target.workspaceId, installationId, signal),
    [target, other, installationId],
  );
  const read = usePluginProjection(
    other,
    `details/${installationId}/${generation}/${version}`,
    load,
    ({ events }) =>
      events.some(
        (event) =>
          event.type === "plugin.access.changed" ||
          (event.type === "plugin.installation.changed" && event.resourceId === installationId),
      ) && "suspend",
  );
  const current = selected ? read.data : loading ? null : data;
  const item = current?.installation;
  const changed =
    !!selected &&
    (!other ||
      (item &&
        (item.workspaceId !== other.workspaceId ||
          item.installationId !== installationId ||
          item.generation !== generation ||
          item.digest !== digest)));
  const reason = changed ? "scope_changed" : selected && read.offline ? (read.readFailure ?? "offline") : null;
  const update = () => {
    if (selected && choice) reload((i) => i + 1);
    else {
      select(null);
      refresh();
    }
  };
  const issue = reason ? <PluginProblem reason={reason} refresh={update} /> : null;
  const label = (ws: Pick<Workspace, "id" | "name">) =>
    choices.some((w) => w.id !== ws.id && w.name === ws.name) ? `${ws.name} · ${shortenIdentifier(ws.id)}` : ws.name;
  const picker =
    choice && choices.length > 1 ? (
      <button
        type="button"
        className="btn xs"
        aria-haspopup="menu"
        aria-label={t("draft.wsAria", { name: label(choice) })}
        onClick={(e) =>
          overlays.menu(
            e.currentTarget,
            choices.map((ws) => ({
              label: label(ws),
              checked: ws.id === choice.id,
              run: () => {
                if (ws.id === choice.id) return;
                select(ws.id === target.address ? null : ws.id);
                reload((i) => i + 1);
                if (ws.id === target.address) refresh();
              },
            })),
          )
        }
      >
        <Icon name="folder" cls="xs" />
        <bdi>{label(choice)}</bdi>
        <Icon name="down" cls="xs" />
      </button>
    ) : name && !changed ? (
      <bdi className="plugin-caption">{name}</bdi>
    ) : null;
  return (
    <div className="plugin-stack">
      {data.recent ? (
        <Disclosure
          variant="section"
          summary={t("plugins.recent")}
          onToggle={(show) => {
            setExpanded(show);
            if (show) update();
          }}
        >
          {runs ? (
            <div className="plugin-stack">
              <div className="plugin-line">
                {picker}
                {!issue ? (
                  <>
                    <span className="plugin-grow">
                      {!current ? t("common.loading") : !current.recent?.length ? t("plugins.noRuns") : null}
                    </span>
                    <button type="button" className="btn xs" disabled={!current} onClick={update}>
                      {t("right.refresh")}
                    </button>
                  </>
                ) : null}
              </div>
              {issue ?? (current?.recent ? <RecentRuns rows={current.recent} /> : null)}
            </div>
          ) : null}
        </Disclosure>
      ) : null}
      <div className="plugin-line">
        <button
          className="btn sm ghost"
          type="button"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            if (!open) update();
          }}
        >
          {t(open ? "common.cancel" : "plugins.export")}
        </button>
        {open && !runs ? picker : null}
      </div>
      {open ? (
        issue ? (
          runs ? null : (
            issue
          )
        ) : current ? (
          <ExportPreview
            key={selected ?? target.address}
            data={current}
            target={other ?? target}
            refresh={update}
            close={() => setOpen(false)}
          />
        ) : (
          <span role="status">{t("common.loading")}</span>
        )
      ) : null}
    </div>
  );
}

function ExportPreview({
  data,
  target,
  refresh,
  close,
}: {
  data: PluginDetails;
  target: PluginTarget;
  refresh: () => void;
  close: () => void;
}) {
  const t = useT();
  const { perform, busy, failure } = usePluginMutation();
  const [include, setInclude] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const scopeId = useId();
  const { installationId, digest, generation } = data.installation;
  // Without an execution workspace the Host can still project the script's initial values.
  const canInclude =
    target.workspaceId !== PLUGIN_HOME &&
    !!(data.privateState || data.preservedState || Object.keys(data.preferences ?? {}).length);
  const includeValues = canInclude && include;
  const report = diagnosticFile(data, includeValues);
  return (
    <div className="plugin-stack plugin-preview">
      <strong>{t("plugins.exportPreview")}</strong>
      {canInclude ? (
        <div className="plugin-line">
          <button
            className={include ? "switch on" : "switch"}
            type="button"
            role="switch"
            disabled={busy}
            aria-checked={include}
            aria-label={t("plugins.includeValues")}
            aria-describedby={scopeId}
            onClick={() => setInclude(!include)}
          />
          <div className="plugin-grow">
            <div>{t("plugins.includeValues")}</div>
            <WorkspaceDataScope target={target} id={scopeId} />
          </div>
        </div>
      ) : null}
      <pre dir="ltr" className="plugin-source">
        {report}
      </pre>
      <div className="plugin-line">
        <button
          type="button"
          className="btn sm primary"
          disabled={busy}
          onClick={() =>
            void perform(async () => {
              const controller = new AbortController();
              pending.current = controller;
              const signal = AbortSignal.any([target.session, controller.signal]);
              const live = await target.api.details(target.workspaceId, installationId, signal);
              if (
                signal.aborted ||
                live.installation.workspaceId !== target.workspaceId ||
                live.installation.installationId !== installationId ||
                live.installation.digest !== digest ||
                live.installation.generation !== generation ||
                diagnosticFile(live, includeValues) !== report
              )
                throw Error("state_conflict");
              const saved = await saveClientFileDetailed({
                filename: `ramulus-plugin-${digest.slice(0, 12)}.json`,
                blob: new Blob([report], { type: "application/json" }),
              });
              if (!saved.saved && !saved.canceled) throw Error("unavailable");
              if (saved.saved && !signal.aborted) close();
            })
          }
        >
          {t("common.save")}
        </button>
      </div>
      {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
    </div>
  );
}
