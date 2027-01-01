import type { PluginInstallation, PluginMeasurementReview } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { WizardOptionCard, WizardOptionGroup } from "../ui/Wizard.tsx";
import { storeBuild } from "./channel.ts";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { PluginProblem, PluginRunView } from "./PluginView.tsx";
import { openedView, useViewOwner } from "./view-owner.ts";

type Choices = { targets: PluginMeasurementReview[]; expiresAt: number };
type Measurement = Pick<PluginMeasurementReview, "targetId" | "label"> & { runId: string };

// Only the operator can discover targets. Selection stays in this panel and
// the command carries a one-use handle, never a session ID or arbitrary input.
export function MeasurementAction({
  target,
  item,
  actionId,
  kind,
  dimension,
  refresh,
}: {
  target: PluginTarget;
  item: PluginInstallation;
  actionId: string;
  kind: PluginMeasurementReview["kind"];
  dimension: string;
  refresh: () => void;
}) {
  const t = useT();
  const owner = useViewOwner();
  const { busy, failure, perform } = usePluginMutation();
  const [loading, setLoading] = useState<AbortController | null>(null);
  const [choices, setChoices] = useState<Choices | null>(null);
  const [chosen, select] = useState<PluginMeasurementReview | null>(null);
  const [expired, setExpired] = useState(false);
  const [result, setResult] = useState<Measurement | null>(null);
  useEffect(() => () => loading?.abort(), [loading]);
  useEffect(() => {
    if (!choices?.targets.length) return;
    const timer = setTimeout(
      () => {
        select(null);
        setChoices(null);
        setExpired(true);
      },
      Math.max(0, choices.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [choices]);
  if (
    storeBuild ||
    !target.operator ||
    target.remoteName ||
    target.session.aborted ||
    !target.online ||
    item.workspaceId !== target.workspaceId ||
    (dimension !== "width" && dimension !== "height") ||
    !target.api.measureTargets
  )
    return (
      <span role="status" className="plugin-caption">
        {t("plugins.measureUnsupported")}
      </span>
    );
  const scope = t(kind === "browser" ? "plugins.measureBrowser" : "plugins.measureWindow");
  const metric = t(dimension === "width" ? "browser.viewportWidth" : "browser.viewportHeight");
  const cancel = () => {
    loading?.abort();
    setLoading(null);
    select(null);
    setChoices(null);
  };
  const list = () =>
    void perform(async () => {
      owner.clear();
      setResult(null);
      setExpired(false);
      setChoices(null);
      select(null);
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, target.session]);
      setLoading(controller);
      try {
        const targets = await target.api.measureTargets(target.workspaceId, item.installationId, actionId, signal);
        if (signal.aborted) return;
        if (targets.some((entry) => entry.dimension !== dimension || entry.kind !== kind)) throw Error("scope_changed");
        const expiresAt = Math.min(Date.now() + 30000, ...targets.map((entry) => entry.expiresAt));
        if (expiresAt <= Date.now()) setExpired(true);
        else setChoices({ targets, expiresAt });
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        setLoading(null);
      }
    });
  const measure = () =>
    void perform(async () => {
      if (!choices || !chosen || !choices.targets.includes(chosen)) return;
      cancel();
      if (choices.expiresAt <= Date.now()) {
        setExpired(true);
        return;
      }
      const runId = await owner.show(
        sendPlugin(target, "plugin.operation.run", {
          workspaceId: target.workspaceId,
          installationId: item.installationId,
          actionId,
          expectedGeneration: item.generation,
          digest: item.digest,
          handle: chosen.handle,
        }).then((receipt) => openedView(target, receipt)),
      );
      setResult({ runId, label: chosen.label, targetId: chosen.targetId });
    });

  return (
    <div className="plugin-stack plugin-review">
      <strong>
        {scope} · {metric}
      </strong>
      <span className="plugin-caption">{t("plugins.measureHint")}</span>
      {loading ? <span role="status">{t("common.loading")}</span> : null}
      {expired ? <span role="status">{t("plugins.reviewExpired")}</span> : null}
      {choices?.targets.length ? (
        <>
          <span>
            {t("library.workspace")} · <bdi>{target.workspaceName ?? target.workspaceId}</bdi> · <bdi>{item.title}</bdi>{" "}
            · <code>{actionId}</code>
          </span>
          <WizardOptionGroup label={scope}>
            {choices.targets.map((choice) => (
              <WizardOptionCard
                compact
                key={choice.handle}
                title={<bdi>{choice.label}</bdi>}
                description={<code dir="ltr">{choice.targetId}</code>}
                selected={choice === chosen}
                onSelect={() => select(choice)}
              />
            ))}
          </WizardOptionGroup>
        </>
      ) : choices ? (
        <span role="status">{t("plugins.measureEmpty")}</span>
      ) : null}
      <div className="plugin-line">
        {loading || choices ? (
          <button className="btn sm" type="button" onClick={cancel}>
            {t("common.cancel")}
          </button>
        ) : null}
        {choices?.targets.length ? (
          <button className="btn sm primary" disabled={busy || !chosen} type="button" onClick={measure}>
            {t("plugins.measureOnce")} · {metric}
          </button>
        ) : !loading ? (
          <button className="btn sm" disabled={busy} type="button" onClick={list}>
            {t(choices || expired ? "right.refresh" : "plugins.measureChoose")}
          </button>
        ) : null}
      </div>
      {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
      {result ? (
        <>
          <bdi>
            {result.label} · <code dir="ltr">{result.targetId}</code>
          </bdi>
          <PluginRunView
            key={result.runId}
            target={target}
            runId={result.runId}
            installed={item}
            measurement={actionId}
          />
        </>
      ) : null}
    </div>
  );
}
