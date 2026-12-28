import type { PluginDetails, PluginRunSummary } from "@ramulus/core";
import { useState } from "react";
import { type T, useLocale, useT } from "../i18n.tsx";
import { saveClientFileDetailed } from "../platform-io.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { type PluginTarget, usePluginMutation } from "./connection.ts";
import { diagnosticFile, runOutcome } from "./diagnostics.ts";
import { PluginProblem } from "./PluginView.tsx";

function summary(t: T, row: PluginRunSummary) {
  const effect =
    row.effect &&
    t(
      row.effect === "pull"
        ? "plugins.pullDraft"
        : row.effect === "test"
          ? "plugins.stagedTest"
          : row.effect === "patch"
            ? "plugins.applyEdit"
            : "plugins.modelReview",
    );
  return [row.mode === "sample" ? t("plugins.sample") : undefined, effect, t(runOutcome(row))]
    .filter(Boolean)
    .join(" · ");
}

export function RecentRuns({
  rows,
  refresh,
  loading,
}: {
  rows: PluginRunSummary[];
  refresh: () => void;
  loading: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  const elapsed = new Intl.NumberFormat(locale, { style: "unit", unit: "millisecond", unitDisplay: "short" });
  return (
    <Disclosure
      variant="card"
      summary={t("plugins.recent")}
      onToggle={(open) => {
        if (open) refresh();
      }}
    >
      <div className="plugin-stack">
        <div className="plugin-line">
          <span className="plugin-grow">
            {loading ? t("common.loading") : !rows.length ? t("plugins.noRuns") : null}
          </span>
          <button type="button" className="btn xs" disabled={loading} onClick={refresh}>
            {t("right.refresh")}
          </button>
        </div>
        {!loading
          ? rows.map((run) => (
              <div className="plugin-entry" key={run.runId}>
                <div className="plugin-line">
                  <code>{run.actionId}</code>
                  <span className="plugin-caption">
                    {time.format(run.startedAt)} · {run.digest.slice(0, 8)}
                  </span>
                </div>
                <div
                  className={
                    run.outcome === "unknown" || run.status === "outcome_unknown" ? "plugin-warning" : undefined
                  }
                >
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
            ))
          : null}
      </div>
    </Disclosure>
  );
}

export function Diagnostics({
  data,
  target,
  refresh,
  loading,
}: {
  data: PluginDetails;
  target: PluginTarget;
  refresh: () => void;
  loading: boolean;
}) {
  const t = useT();
  const { perform, busy, failure } = usePluginMutation();
  const [include, setInclude] = useState(false);
  const [open, setOpen] = useState(false);
  const report = open && !loading ? diagnosticFile(data, include) : null;
  const { installationId, digest, generation } = data.installation;
  const canInclude = !!(data.privateState || data.preservedState || Object.keys(data.preferences ?? {}).length);
  return (
    <div className="plugin-stack">
      <div className="plugin-line">
        <button
          className="btn xs"
          type="button"
          aria-expanded={open}
          disabled={busy}
          onClick={() => {
            setInclude(false);
            setOpen(!open);
            if (!open) refresh();
          }}
        >
          {t(open ? "common.cancel" : "plugins.export")}
        </button>
      </div>
      {open ? (
        report ? (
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
                  onClick={() => setInclude(!include)}
                />
                <span className="plugin-grow">{t("plugins.includeValues")}</span>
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
                    const live = await target.api.details(target.workspaceId, installationId);
                    if (
                      target.session.aborted ||
                      live.installation.workspaceId !== target.workspaceId ||
                      live.installation.installationId !== installationId ||
                      live.installation.digest !== digest ||
                      live.installation.generation !== generation ||
                      diagnosticFile(live, include) !== report
                    )
                      throw Error("state_conflict");
                    const saved = await saveClientFileDetailed({
                      filename: `ramulus-plugin-${digest.slice(0, 12)}.json`,
                      blob: new Blob([report], { type: "application/json" }),
                    });
                    if (!saved.saved && !saved.canceled) throw Error("unavailable");
                    if (saved.saved) {
                      setOpen(false);
                      setInclude(false);
                    }
                  })
                }
              >
                {t("common.save")}
              </button>
            </div>
            {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
          </div>
        ) : (
          <span role="status">{t("common.loading")}</span>
        )
      ) : null}
    </div>
  );
}
