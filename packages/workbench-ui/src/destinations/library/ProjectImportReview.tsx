import type { ProjectApplyRequest, ProjectApplyResult, ProjectExportBundle } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useShell } from "../../shell/context.ts";
import { WizardFooter, WizardHead, WizardOptionCard, WizardOptionGroup, WizardStep } from "../../ui/Wizard.tsx";

export function ProjectImportReview({
  workspaceId,
  bundle,
  close,
  changed,
}: {
  workspaceId: string;
  bundle: ProjectExportBundle;
  close: () => void;
  changed: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const [mode, setMode] = useState<ProjectApplyRequest["mode"]>("merge");
  const [plan, setPlan] = useState<ProjectApplyResult | null>(null);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [request, reload] = useState({ workspaceId, bundle });
  const review = host.client.libraryProjectReview;
  useEffect(() => {
    const ctrl = new AbortController();
    setPlan(null);
    setFailure("");
    if (!review) setFailure(t("library.organize.upgrade"));
    else
      void review(request.workspaceId, { bundle: request.bundle, mode }, ctrl.signal)
        .then((result) => {
          if (!ctrl.signal.aborted) setPlan(result);
        })
        .catch((error) => {
          if (!ctrl.signal.aborted) setFailure(error.message);
        });
    return () => ctrl.abort();
  }, [review, request, mode, t]);
  const confirm = async () => {
    if (!plan || busy || !review || failure) return;
    const removing = plan.changes.filter((c) => c.removed.length);
    if (
      removing.length &&
      !(await api.overlays.confirm({
        title: t("library.transfer.confirm"),
        body: (
          <ul>
            {removing.map((c) => (
              <li key={c.kind + c.name}>
                {c.name} · {t("library.transfer.remove", { targets: c.removed.join(", ") })}
              </li>
            ))}
          </ul>
        ),
        danger: true,
        ok: t("library.transfer.replace"),
      }))
    )
      return;
    setBusy(true);
    try {
      const result = await review(workspaceId, { bundle, mode, version: plan.version });
      if (!result.committed) throw new Error(t("library.organize.unconfirmed"));
      api.overlays.toast(t("library.projects.applied", { count: result.applied }), { kind: "ok" });
      changed();
      close();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="wiz-form">
      <WizardStep stepKey="plan">
        <WizardHead
          title={t("library.transfer.title")}
          sub={bundle.formatVersion === 1 ? t("library.transfer.legacy") : undefined}
        />
        <WizardOptionGroup label={t("library.projects.apply")} layout="stack">
          {(["merge", "replace"] as const).map((value) => (
            <WizardOptionCard
              key={value}
              compact
              selected={mode === value}
              disabled={busy}
              onSelect={() => {
                if (mode !== value) {
                  setPlan(null);
                  setMode(value);
                }
              }}
              title={t(`library.transfer.${value}`)}
              description={t(`library.transfer.${value}Hint`)}
            />
          ))}
        </WizardOptionGroup>
        {failure ? (
          <div className="wiz-err" role="alert">
            {failure}
            <button type="button" className="btn sm" onClick={() => reload({ workspaceId, bundle })}>
              {t("common.retry")}
            </button>
          </div>
        ) : !plan ? (
          <p role="status">{t("library.loading")}</p>
        ) : (
          <>
            <p role="status">
              {t("library.transfer.summary", {
                created: plan.created,
                updated: plan.updated,
                skipped: plan.skipped,
                missing: plan.missing,
                conflicts: plan.conflicts,
              })}
            </p>
            <ul className="library-rows">
              {plan.changes.map((c) => (
                <li key={c.kind + c.name} className="lib-review-update">
                  <strong>
                    {c.name} · {t(`library.transfer.${c.action}`)}
                    {c.disabled ? ` · ${t("library.transfer.disabled")}` : ""}
                  </strong>
                  {c.reason ? <span>{t(`library.transfer.${c.reason}`)}</span> : null}
                  {c.added.length ? <span>{t("library.transfer.add", { targets: c.added.join(", ") })}</span> : null}
                  {c.removed.length ? (
                    <span>{t("library.transfer.remove", { targets: c.removed.join(", ") })}</span>
                  ) : null}
                  {bundle.entries
                    .find((item) => item.kind === c.kind && item.name === c.name)
                    ?.pins?.map((pin) => (
                      <span key={pin.executor}>
                        {pin.executor} · {t("library.organize.revision", { rev: pin.revision })}
                      </span>
                    ))}
                </li>
              ))}
            </ul>
          </>
        )}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryDisabled={!plan || !!failure || (!plan.created && !plan.updated)}
        primaryBusy={busy}
        primaryType="button"
        primaryLabel={t("library.transfer.apply", { count: plan ? plan.created + plan.updated : 0 })}
        onPrimary={() => void confirm()}
      />
    </div>
  );
}
