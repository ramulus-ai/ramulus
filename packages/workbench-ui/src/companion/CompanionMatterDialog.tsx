import { newCommandId } from "@ramulus/client";
import { useId, useState } from "react";
import { useT } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useDialogDismiss } from "../ui/overlays.tsx";
import { WizardFooter, WizardSection } from "../ui/Wizard.tsx";
import { openCompanionViewTab } from "./keys.ts";
import { companionWorkError, type useCompanionMatters, type useCompanionWorkers } from "./use-companion.ts";

interface MatterDialogOptions {
  existing?: { matterId: string; title: string; notes: string };
  createMatter: ReturnType<typeof useCompanionMatters>["createMatter"];
  startWorker: ReturnType<typeof useCompanionWorkers>["startWorker"];
  onCreated: (matterId: string) => void;
}

export function openCompanionMatterDialog(api: ShellApi, options: MatterDialogOptions) {
  api.overlays.dialog((close) => <MatterTaskDialog {...options} onClose={close} />, {
    title: api.t(options.existing ? "companion.worker.start" : "companion.matters.newTitle"),
    cls: "wiz",
  });
}

// Open the full view only after the Host confirms a new matter. Cancel leaves the current chat in place.
export function newMatterFromPanel(
  api: ShellApi,
  companionId: string,
  { createMatter }: Pick<MatterDialogOptions, "createMatter">,
  startWorker: MatterDialogOptions["startWorker"],
) {
  openCompanionMatterDialog(api, {
    createMatter,
    startWorker,
    onCreated: (matterId) => openCompanionViewTab(api, "matters", { companionId, matterSlug: matterId }),
  });
}

function MatterTaskDialog({
  existing,
  createMatter,
  startWorker,
  onCreated,
  onClose,
}: MatterDialogOptions & { onClose: () => void }) {
  const t = useT();
  const [title, setTitle] = useState(existing?.title ?? "");
  const [notes, setNotes] = useState(existing?.notes ?? "");
  const [matterId, setMatterId] = useState(existing?.matterId);
  const [busy, setBusy] = useState<"save" | "assign" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ commandId: string; assign: boolean } | null>(null);
  const errorId = useId();
  const saved = !existing && !!matterId;
  const locked = !!busy || saved || !!pending;
  const tooLong = notes.trim().length > 8000;
  useDialogDismiss(() => !!busy);

  const submit = async (assign: boolean) => {
    const name = title.trim();
    const text = notes.trim();
    if (!name || busy || (assign && tooLong)) return;
    setBusy(assign ? "assign" : "save");
    setError(null);
    try {
      let id = matterId;
      if (!id) {
        // The Host assigns a unique slug. Only a confirmed ID can own the task.
        const commandId = pending?.commandId ?? newCommandId();
        const created = await createMatter({ title: name, ...(text ? { notes: text } : {}) }, commandId);
        const code = created.receipt?.error?.code;
        id = created.receipt?.result?.matterId;
        if (created.transportUnknown || code === "outcome_unknown" || (!created.error && !id)) {
          setPending({ commandId, assign });
          setError(t("err.outcomeUnknown"));
          return;
        }
        setPending(null);
        if (created.error || !id) {
          setError(
            code === "conflict"
              ? t("companion.matters.nameTaken")
              : (companionWorkError(t, created) ?? t("err.generic")),
          );
          return;
        }
        setMatterId(id);
        onCreated(id);
      }
      if (assign) {
        // A retry after a successful save must never create another matter.
        const commandId = (matterId && pending?.commandId) || newCommandId();
        const result = await startWorker({ matterId: id, title: name, brief: text || name }, commandId);
        const unknown = result.transportUnknown || result.receipt?.error?.code === "outcome_unknown";
        setPending(unknown ? { commandId, assign } : null);
        const failure = companionWorkError(t, result);
        if (failure) {
          setError(failure);
          return;
        }
      }
      onClose();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="wiz-form">
      <div className="wiz-body">
        <WizardSection title={t("common.name")}>
          <input
            className="input"
            aria-label={t("common.name")}
            aria-describedby={error && !matterId ? errorId : undefined}
            placeholder={t("companion.matters.newPlaceholder")}
            value={title}
            maxLength={160}
            readOnly={locked}
            onChange={(e) => {
              setTitle(e.target.value);
              setError(null);
            }}
          />
          {error && !matterId ? (
            <div id={errorId} role="alert" className="notice err">
              {error}
            </div>
          ) : null}
        </WizardSection>
        <WizardSection title={t("companion.matters.newPrompt")}>
          <textarea
            className="input"
            rows={4}
            aria-label={t("companion.matters.newPrompt")}
            maxLength={64000}
            value={notes}
            readOnly={locked}
            onChange={(e) => {
              setNotes(e.target.value);
              setError(null);
            }}
          />
          {tooLong ? (
            <div role="alert" className="notice err">
              {t("companion.worker.briefLimit")}
            </div>
          ) : null}
          {matterId && error ? (
            <div role="alert" className="notice err">
              <span>{saved ? t("companion.matters.saved", { reason: error }) : error}</span>
            </div>
          ) : null}
        </WizardSection>
      </div>

      <WizardFooter
        left={
          !matterId && !pending ? (
            <button className="btn" type="button" disabled={!title.trim() || !!busy} onClick={() => void submit(false)}>
              {busy === "save" ? <span className="spin" aria-hidden="true" /> : null}
              {t("companion.matters.create")}
            </button>
          ) : null
        }
        onCancel={matterId || pending ? onClose : undefined}
        cancelLabel={saved ? t("common.close") : undefined}
        cancelDisabled={!!busy}
        primaryType="button"
        primaryLabel={pending || (saved && error) ? t("common.retry") : t("companion.matters.assign")}
        primaryBusy={busy === "assign"}
        primaryDisabled={!title.trim() || !!busy || (tooLong && pending?.assign !== false)}
        onPrimary={() => void submit(pending?.assign ?? true)}
      />
    </div>
  );
}
