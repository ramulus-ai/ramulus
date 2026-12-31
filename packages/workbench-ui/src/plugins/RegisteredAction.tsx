import { type PluginInstallation, type PluginOperationReview, pluginOperationCapability } from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { PluginProblem, PluginRunView } from "./PluginView.tsx";
import { openedView, useViewOwner } from "./view-owner.ts";

export function RegisteredAction({
  target,
  item,
  actionId,
  opRef,
  review,
  refresh,
}: {
  target: PluginTarget;
  item: PluginInstallation;
  actionId: string;
  opRef: string;
  review: PluginOperationReview | undefined;
  refresh: () => void;
}) {
  const t = useT();
  const overlays = useOverlays();
  const { busy, failure, perform } = usePluginMutation();
  const owner = useViewOwner();
  const [run, setRun] = useState<{ id: string; operation: PluginOperationReview["target"] }>();
  if (!review || !target.operator)
    return (
      <div className="plugin-line">
        <span className="plugin-grow">
          {t("plugins.operationMissing")} <code>{opRef}</code>
        </span>
        <button type="button" className="btn sm" onClick={refresh}>
          {t("right.refresh")}
        </button>
      </div>
    );
  const program = review.target.kind === "program";
  const label = t(
    program
      ? "plugins.operationProgram"
      : review.target.kind === "json"
        ? review.target.network === "public"
          ? "plugins.operationPublic"
          : "plugins.operationField"
        : "plugins.operationHealth",
  );
  const invoke = () =>
    void perform(async () => {
      try {
        let current = review;
        if (current.expiresAt - Date.now() < 30000) {
          const fresh = await target.api.describe(target.workspaceId, item.installationId, actionId, target.session);
          const entry = fresh.action.entries[0];
          if (
            !fresh.operation ||
            entry?.kind !== "toolRef" ||
            entry.opRef !== opRef ||
            fresh.installation.workspaceId !== target.workspaceId ||
            fresh.installation.installationId !== item.installationId ||
            fresh.installation.digest !== item.digest ||
            fresh.installation.generation !== item.generation ||
            fresh.action.id !== actionId ||
            fresh.operation.target.kind !== review.target.kind ||
            pluginOperationCapability(fresh.operation.target) !== pluginOperationCapability(review.target)
          )
            throw Error("scope_changed");
          current = fresh.operation;
        }
        const operation = current.target;
        if (target.session.aborted) return;
        if (
          !(await overlays.confirm({
            title: label,
            ok: t("tool.verb.execute"),
            danger: program,
            body: (
              <div className="plugin-stack">
                <strong>
                  <bdi>{item.title}</bdi> · {actionId} · <code>{item.digest.slice(0, 12)}</code>
                </strong>
                {operation.kind === "json" && operation.network === "public" ? (
                  <Disclosure
                    summary={
                      <>
                        {t("library.workspace")} · <bdi>{target.workspaceName ?? target.workspaceId}</bdi>
                      </>
                    }
                  >
                    <bdi>{current.directory}</bdi>
                  </Disclosure>
                ) : (
                  <bdi>{current.directory}</bdi>
                )}
                {operation.kind === "program" ? (
                  <>
                    <code dir="ltr">{JSON.stringify([operation.program, ...operation.args])}</code>
                    <span className="plugin-caption">
                      SHA-256 · <code>{operation.sha256}</code>
                    </span>
                    <span>{t("plugins.operationRisk", { principal: operation.principal })}</span>
                  </>
                ) : operation.kind === "json" ? (
                  <>
                    <code dir="ltr">GET {operation.url}</code>
                    <code dir="ltr">
                      {operation.field.join(".")} ·{" "}
                      {Array.isArray(operation.output) ? operation.output.join(" | ") : operation.output}
                    </code>
                    <span>{t("plugins.operationRead")}</span>
                  </>
                ) : (
                  <>
                    <code dir="ltr">HEAD {operation.url}</code>
                    <span>{t("plugins.operationProbe")}</span>
                  </>
                )}
              </div>
            ),
          }))
        )
          return;
        if (target.session.aborted) return;
        const id = await owner.show(
          sendPlugin(target, "plugin.operation.run", {
            workspaceId: target.workspaceId,
            installationId: item.installationId,
            actionId,
            expectedGeneration: item.generation,
            digest: item.digest,
            handle: current.handle,
          }).then((receipt) => openedView(target, receipt)),
        );
        setRun({ id, operation });
      } finally {
        refresh();
      }
    });
  return (
    <>
      <div className="plugin-line">
        <div className="plugin-grow">
          <strong>{label}</strong> · <code>{opRef}</code>
        </div>
        <button type="button" className="btn sm" disabled={busy || !target.online} onClick={invoke}>
          {t("tool.verb.execute")}
        </button>
      </div>
      {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
      {run ? (
        <PluginRunView operation={run.operation} key={run.id} target={target} runId={run.id} installed={item} />
      ) : null}
    </>
  );
}
