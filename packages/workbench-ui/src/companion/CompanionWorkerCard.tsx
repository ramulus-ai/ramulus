import { newCommandId } from "@ramulus/client";
import type { CompanionSummary, CompanionWorkerSession } from "@ramulus/core";
import { useLayoutEffect, useRef, useState } from "react";
import type { CommandOutcome } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useFormTier, useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { CompanionWorkAvatar } from "./CompanionWorkAvatar.tsx";
import { useCompanionSlice } from "./companion-ref.ts";
import { workerDisplayStatus } from "./display-status.ts";
import { companionWorkError } from "./use-companion.ts";

interface WorkerCardProps {
  companion: CompanionSummary;
  worker: CompanionWorkerSession;
  onSend: (workerId: string, text: string, commandId: string) => Promise<CommandOutcome>;
  onStop: (workerId: string) => Promise<CommandOutcome>;
}

type DisplayStatus = ReturnType<typeof workerDisplayStatus>;

function WorkerStatus({ status, compact = false }: { status: DisplayStatus; compact?: boolean }) {
  const t = useT();
  return (
    <span className="companion-worker-state" role="status">
      {t(
        status === "running" && !compact
          ? "companion.worker.backgroundRunning"
          : status === "idle"
            ? "companion.turn.status.completed"
            : `companion.worker.status.${status}`,
      )}
    </span>
  );
}

// The overlay outlives its opening render. Follow the same Host projection as the
// transcript so a finished task no longer offers Stop, even with the sheet open.
function WorkerActions({ companion, worker, onSend, onStop, close }: WorkerCardProps & { close: () => void }) {
  const api = useShell();
  const t = useT();
  const { companionId, workerId } = worker;
  const current = useCompanionSlice(companionId, (s) =>
    s.companionWorkers?.[companionId]?.find((w) => w.workerId === workerId),
  );
  const owner = useCompanionSlice(companionId, (s) => s.companions.find((c) => c.companionId === companionId));
  const status = workerDisplayStatus(current ?? worker);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<"send" | "stop" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const { keyboardAware } = useDeviceEnvironment();
  const mobile = useFormTier() === "mobile";
  useLayoutEffect(() => {
    // Keep Enter away from Stop. On phones, wait for an explicit tap to open the keyboard.
    const target = mobile || keyboardAware ? form.current : form.current?.querySelector("input");
    target?.focus({ preventScroll: true });
  }, [mobile, keyboardAware]);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const canSend = current && status !== "archived" && status !== "stopped";
  const submit = async (action: "send" | "stop") => {
    const text = draft.trim();
    if (busy || !canSend || (action === "send" && !text)) return;
    setBusy(action);
    setError(null);
    // Preserve the operation ID if the user resubmits after a lost receipt.
    const commandId = pendingId ?? newCommandId();
    const result = action === "send" ? await onSend(workerId, text, commandId) : await onStop(workerId);
    if (action === "send") {
      const unknown = result.transportUnknown || result.receipt?.error?.code === "outcome_unknown";
      setPendingId(unknown ? commandId : null);
    }
    const message = companionWorkError(t, result);
    if (message) {
      setBusy(null);
      setError(message);
      return;
    }
    close();
    if (action === "send") api.overlays.toast(t("companion.worker.sent"), { kind: "ok" });
  };

  return (
    <form
      ref={form}
      tabIndex={-1}
      aria-label={worker.title}
      className="companion-worker-actions"
      onSubmit={(event) => {
        event.preventDefault();
        void submit("send");
      }}
    >
      <div className="companion-worker-head">
        <CompanionWorkAvatar companion={owner ?? companion} status={status} showMark={false} size={34} />
        <div className="grow">
          <strong>{worker.title}</strong>
          <WorkerStatus status={status} />
        </div>
        {current && (status === "queued" || status === "running") ? (
          <button
            type="button"
            className="btn sm ghost danger"
            aria-label={t("companion.worker.stop")}
            disabled={!!busy}
            onClick={() => void submit("stop")}
          >
            {busy === "stop" ? <span className="spin" /> : <Icon name="stop" cls="sm" />}
            {t("companion.turn.stop")}
          </button>
        ) : null}
      </div>
      {canSend ? (
        <div className="input-wrap">
          <input
            aria-label={t("companion.worker.send")}
            placeholder={t("companion.matters.addRequirement")}
            value={draft}
            onKeyDown={(event) => {
              if (
                event.key !== "Enter" ||
                event.defaultPrevented ||
                event.nativeEvent.isComposing ||
                event.keyCode === 229
              )
                return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
            onChange={(e) => {
              setDraft(e.target.value);
              setError(null);
            }}
            readOnly={!!busy || !!pendingId}
            autoComplete="off"
            maxLength={16000}
          />
          <button
            type="submit"
            className="ibtn"
            aria-label={t(pendingId ? "common.retry" : "common.send")}
            disabled={!!busy || !draft.trim()}
          >
            {busy === "send" ? <span className="spin" /> : <Icon name="arrowUp" />}
          </button>
        </div>
      ) : null}
      {error ? (
        <div className="err" role="alert">
          {error}
        </div>
      ) : null}
    </form>
  );
}

/** A manual task can have no chat card. All three entry points address the same Worker. */
export function WorkerActionsButton({ variant, ...props }: WorkerCardProps & { variant: "chat" | "panel" | "matter" }) {
  const api = useShell();
  const t = useT();
  const status = props.worker.status;
  if (status === "archived" || status === "stopped") return null;
  const label = t(variant === "chat" ? "common.more" : "companion.matters.addRequirement");
  return (
    <button
      type="button"
      className={variant === "chat" ? "ibtn companion-worker-more" : variant === "panel" ? "ibtn sm" : "btn sm"}
      aria-haspopup="dialog"
      aria-label={label}
      data-tip={variant === "matter" ? undefined : label}
      onClick={(event) =>
        api.overlays.popover(event.currentTarget, (close) => <WorkerActions {...props} close={close} />, {
          cls: "companion-worker-pop",
          side: "bottom",
          align: "end",
          toggle: true,
          focus: false,
        })
      }
    >
      <Icon name={variant === "chat" ? "more" : "reply"} cls={variant === "panel" ? "xs" : "sm"} />
      {variant === "matter" ? <span>{label}</span> : null}
    </button>
  );
}

// Only the public title and state belong in chat. Main publishes verified results separately.
export function CompanionWorkerCard(props: WorkerCardProps) {
  const api = useShell();
  const t = useT();
  const { worker } = props;
  const { workerId, title } = worker;
  const status = workerDisplayStatus(worker);
  const label = (
    <>
      <CompanionWorkAvatar companion={props.companion} status={status} showMark={false} />
      <span className="companion-worker-copy">
        <span className="companion-worker-name ell" title={title}>
          {title}
        </span>
        <WorkerStatus status={status} compact />
      </span>
    </>
  );
  if (status === "stopped" || status === "archived") {
    return (
      <div className="companion-worker-card" data-state={status}>
        {label}
      </div>
    );
  }
  return (
    <fieldset className="companion-worker-card" data-state={status} aria-label={title}>
      <button
        type="button"
        className="companion-worker-main"
        data-tip={t("companion.panel.work")}
        onClick={() => {
          api.ui.getState().set(() => ({ companionWorkerTarget: { companionId: worker.companionId, workerId } }));
          api.setRtab("work");
        }}
      >
        {label}
      </button>
      <WorkerActionsButton {...props} variant="chat" />
    </fieldset>
  );
}
