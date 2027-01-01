import type { PluginBuildHistory, PluginDraft } from "@ramulus/core";
import { useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";

const labels = {
  queued: "plans.status.queued",
  checking: "plugins.checkSource",
  building: "plugins.compile",
  sampling: "plugins.checkSample",
  ready: "studio.ready",
  cancelled: "plans.status.cancelled",
  failed: "plans.status.failed",
  interrupted: "plans.status.interrupted",
  superseded: "plugins.superseded",
} as const;

/** The server records transitions even if one snapshot spans several phases. */
export function BuildHistory({ draft, history }: { draft: PluginDraft; history: PluginBuildHistory }) {
  const t = useT();
  const locale = useLocale();
  const current = history[0];
  if (!current || current.revision !== draft.revision) return null;
  const index = current.changes?.fileIndex;
  const path = index === undefined ? null : draft.files[index]?.path;
  const format = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
  });
  const number = new Intl.NumberFormat(locale);
  return (
    <Disclosure
      variant="section"
      className="plugin-build-history"
      summary={t("plugins.buildLog")}
      trailing={
        path ? (
          <bdi dir="ltr" title={path}>
            {path}
          </bdi>
        ) : null
      }
    >
      {history.map((attempt) => {
        const { revision, steps, changes } = attempt;
        const first = steps[0];
        if (!first) return null;
        const label = t("plugins.revision", { n: number.format(revision) });
        return (
          <section className="plugin-build" key={attempt.buildId ?? `${revision}-${first.at}`} aria-label={label}>
            <div className="plugin-line">
              <strong className="plugin-grow">{label}</strong>
              {changes && (changes.saved || changes.removed) ? (
                <span className="plugin-caption">
                  {changes.saved ? t("plugins.savedFiles", { n: changes.saved }) : null}
                  {changes.saved && changes.removed ? " · " : null}
                  {changes.removed ? t("plugins.removedFiles", { n: changes.removed }) : null}
                </span>
              ) : first.status === "queued" ? (
                <span className="plugin-caption">{t("plugins.rebuild")}</span>
              ) : null}
            </div>
            <ol>
              {steps.map(({ status, at }) => (
                <li className="plugin-line" key={status} data-phase={status}>
                  <span className="plugin-grow">{t(labels[status])}</span>
                  <time className="plugin-caption num" dateTime={new Date(at).toISOString()}>
                    {format.format(at)}
                  </time>
                </li>
              ))}
            </ol>
          </section>
        );
      })}
    </Disclosure>
  );
}
