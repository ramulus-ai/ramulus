import { newCommandId } from "@ramulus/client";
import { type CompanionSummary, unscopeIdentifier, type Workspace } from "@ramulus/core";
import { useId, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useDialogDismiss } from "../ui/overlays.tsx";
import { WizardFooter, WizardSection } from "../ui/Wizard.tsx";
import { useWorkerWorkspaces, workerWorkspaceRef } from "./CompanionWorkerWorkspace.tsx";
import { openCompanionViewTab } from "./keys.ts";
import { companionWorkError, type useCompanionMatters, type useCompanionWorkers } from "./use-companion.ts";

interface MatterDialogOptions {
  companion: CompanionSummary;
  workspace?: Workspace | undefined;
  existing?: { matterId: string; title: string; notes: string };
  createMatter: ReturnType<typeof useCompanionMatters>["createMatter"];
  startWorker: ReturnType<typeof useCompanionWorkers>["startWorker"];
  onCreated: (matterId: string) => void;
}

export function openCompanionMatterDialog(api: ShellApi, options: MatterDialogOptions) {
  api.overlays.dialog((close) => <MatterTaskDialog {...options} onClose={close} />, {
    title: api.t(options.existing || options.workspace ? "companion.worker.start" : "companion.matters.newTitle"),
    cls: "wiz",
  });
}

// Open the full view only after the Host confirms a new matter. Cancel leaves the current chat in place.
export function newMatterFromPanel(
  api: ShellApi,
  companion: CompanionSummary,
  { createMatter }: Pick<MatterDialogOptions, "createMatter">,
  startWorker: MatterDialogOptions["startWorker"],
  workspace?: Workspace,
) {
  openCompanionMatterDialog(api, {
    companion,
    workspace,
    createMatter,
    startWorker,
    onCreated: (matterId) =>
      openCompanionViewTab(api, "matters", { companionId: companion.companionId, matterSlug: matterId }),
  });
}

function MatterTaskDialog({
  companion,
  workspace,
  existing,
  createMatter,
  startWorker,
  onCreated,
  onClose,
}: MatterDialogOptions & { onClose: () => void }) {
  const t = useT();
  const api = useShell();
  const tier = useFormTier();
  const workspaces = useWorkerWorkspaces(companion);
  const projects = useHostTree((s) => s.projects);
  const [selected, setSelected] = useState<Workspace | null>(workspace ?? null);
  const current = selected && workspaces.get(unscopeIdentifier(selected.id));
  const [more, setMore] = useState(!!workspace || !!existing);
  const [title, setTitle] = useState(existing?.title ?? "");
  const [notes, setNotes] = useState(existing?.notes ?? "");
  const [matterId, setMatterId] = useState(existing?.matterId);
  const [busy, setBusy] = useState<"save" | "assign" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ commandId: string; assign: boolean } | null>(null);
  const errorId = useId();
  const saved = !existing && !!matterId;
  const locked = !!busy || saved || !!pending;
  const text = notes.trim();
  // A short first line is enough to recognize the task. Keep the full brief intact.
  const suggestedName = Array.from(text.split(/\r?\n/, 1)[0] ?? "")
    .slice(0, 80)
    .join("")
    .trim();
  const name = title.trim() || suggestedName;
  const details = [title.trim(), selected?.name].filter(Boolean).join(" · ");
  const tooLong = text.length > 8000;
  // A lost receipt must replay the exact original payload, even if a
  // checkout changed while the Host was offline.
  const unavailable = !!selected && !pending && (!current || current.unavailable || current.branch !== selected.branch);
  const chooseWorkspace = (anchor: HTMLElement) => {
    const names = new Map(projects.map((p) => [p.id, p.name]));
    const select = (ws: Workspace | null) => {
      setSelected(ws);
      setError(null);
    };
    api.overlays.menu(
      anchor,
      [
        { search: { label: t("plans.workspaceSearch"), empty: t("draft.target.wsEmpty") } },
        { label: t("companion.worker.noWorkspaceRef"), checked: !selected, run: () => select(null) },
        { sep: true },
        ...Array.from(workspaces.values(), (ws) => ({
          label: ws.name,
          sub: [names.get(ws.projectId), ws.branch !== ws.name && ws.branch, ws.path].filter(Boolean).join(" · "),
          icon: ws.git ? ("branch" as const) : ("folder" as const),
          checked: selected?.id === ws.id,
          disabled: ws.unavailable ? t("ws.unavailableTag") : false,
          run: () => select(ws),
        })),
      ],
      { align: "start" },
    );
  };
  useDialogDismiss(() => !!busy);

  const submit = async (assign: boolean) => {
    if (!name || busy || (assign && (tooLong || unavailable))) return;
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
          if (code === "conflict") setMore(true);
          setError(
            code === "conflict"
              ? t("companion.matters.nameTaken")
              : (companionWorkError(t, created) ?? t("err.generic")),
          );
          return;
        }
        setMatterId(id);
        onCreated(id);
        if (tier === "mobile" || tier === "medium-sheet") api.setRight(false);
      }
      if (assign) {
        // A retry after a successful save must never create another matter.
        const commandId = (matterId && pending?.commandId) || newCommandId();
        const result = await startWorker(
          {
            matterId: id,
            title: name,
            brief: text || name,
            ...(selected ? { workspaceRef: workerWorkspaceRef(selected) } : {}),
          },
          commandId,
        );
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
    <div className="wiz-form companion-task-form">
      <div className="wiz-body">
        <WizardSection title={t("companion.matters.newPrompt")}>
          <textarea
            className="input"
            rows={3}
            data-dialog-autofocus
            data-sheet-autofocus
            placeholder={t("companion.matters.newPlaceholder")}
            aria-describedby={error ? errorId : undefined}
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
          {error ? (
            <div id={errorId} role="alert" className="notice err">
              <span>{saved ? t("companion.matters.saved", { reason: error }) : error}</span>
            </div>
          ) : null}
        </WizardSection>
        <Disclosure
          variant="section"
          summary={
            <>
              {t("companion.create.more")}
              {!more && details ? <span className="muted"> · {details}</span> : null}
            </>
          }
          open={more}
          onToggle={setMore}
          bodyClassName="companion-wiz-more"
        >
          {more ? (
            <>
              <WizardSection title={t("common.name")}>
                <input
                  className="input"
                  aria-label={t("common.name")}
                  aria-describedby={error && !matterId ? errorId : undefined}
                  placeholder={suggestedName || t("companion.matters.newPlaceholder")}
                  value={title}
                  maxLength={160}
                  readOnly={locked}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    setError(null);
                  }}
                />
              </WizardSection>
              {selected || workspaces.size > 0 ? (
                <WizardSection title={t("companion.worker.workspaceRef")}>
                  <button
                    type="button"
                    className="btn companion-worker-picker"
                    aria-haspopup="dialog"
                    disabled={!!busy || !!pending}
                    onClick={(event) => chooseWorkspace(event.currentTarget)}
                  >
                    <Icon name={selected?.git ? "branch" : "folder"} cls="sm" />
                    <span className="ell">
                      {selected
                        ? [selected.name, selected.branch !== selected.name && selected.branch]
                            .filter(Boolean)
                            .join(" · ")
                        : t("companion.worker.noWorkspaceRef")}
                    </span>
                    <Icon name="down" cls="xs" />
                  </button>
                  {selected && !unavailable ? (
                    <p className="companion-quiet-note">{t("companion.worker.workspaceRefHint")}</p>
                  ) : null}
                </WizardSection>
              ) : null}
            </>
          ) : null}
        </Disclosure>
        {unavailable ? (
          <div className="notice err" role="alert">
            {t("companion.worker.workspaceChanged")}
          </div>
        ) : null}
      </div>

      <WizardFooter
        left={
          !matterId && !pending && !selected ? (
            <button className="btn" type="button" disabled={!name || !!busy} onClick={() => void submit(false)}>
              {busy === "save" ? <span className="spin" aria-hidden="true" /> : null}
              {t("companion.matters.create")}
            </button>
          ) : null
        }
        onCancel={matterId || pending || selected ? onClose : undefined}
        cancelLabel={saved ? t("common.close") : undefined}
        cancelDisabled={!!busy}
        primaryType="button"
        primaryLabel={pending || (saved && error) ? t("common.retry") : t("companion.matters.assign")}
        primaryBusy={busy === "assign"}
        primaryDisabled={!name || !!busy || !!unavailable || (tooLong && pending?.assign !== false)}
        onPrimary={() => void submit(pending?.assign ?? true)}
      />
    </div>
  );
}
