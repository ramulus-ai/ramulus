// Compact inline Web Step-Up unlock banner/panel reused across AccountsPage, AgentsPage, and AuthWizard.
import "../agents/agent-store.css";
import type { HostClient } from "@ramulus/client";
import type { StepUpStartResult, StepUpStatus } from "@ramulus/core";
import { type FormEvent, useId, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { broadcastStepUpStatus } from "../agents/use-step-up.ts";

export function StepUpInlinePanel({
  client,
  title,
  description,
  compact = false,
  onUnlocked,
}: {
  client: Pick<HostClient, "startStepUp" | "verifyStepUp">;
  title?: string;
  description?: string;
  compact?: boolean;
  onUnlocked?: (status: StepUpStatus) => void;
}) {
  const api = useShell();
  const t = useT();
  const inputId = useId();
  const [challenge, setChallenge] = useState<StepUpStartResult | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"start" | "verify" | null>(null);
  const [error, setError] = useState("");

  if (!client.startStepUp || !client.verifyStepUp) return null;

  const start = async () => {
    if (busy || !client.startStepUp) return;
    setBusy("start");
    setError("");
    try {
      const started = await client.startStepUp();
      setChallenge(started);
      setCode(started.code ?? "");
      triggerHaptic(api.platform, api.ui, "selection");
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const verify = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !client.verifyStepUp) return;
    const trimmed = code.trim();
    if (trimmed.length < 6) {
      setError(t("stepUp.invalidCode"));
      return;
    }
    setBusy("verify");
    setError("");
    try {
      const next = await client.verifyStepUp({ code: trimmed });
      broadcastStepUpStatus(client, next);
      setChallenge(null);
      setCode("");
      triggerHaptic(api.platform, api.ui, "success");
      api.overlays.toast(t("stepUp.successToast"), { kind: "ok" });
      onUnlocked?.(next);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      className={`auth-stepup-banner${compact ? " is-compact" : ""}`}
      aria-label={title ?? t("accounts.stepUpBannerTitle")}
    >
      <div className="auth-stepup-head">
        <span className="auth-stepup-ic" aria-hidden="true">
          <Icon name="shield" cls="sm" />
        </span>
        <div className="auth-stepup-copy">
          <b>{title ?? t("accounts.stepUpBannerTitle")}</b>
          <p>{description ?? t("accounts.stepUpBannerDesc")}</p>
        </div>
        {!challenge ? (
          <button
            type="button"
            className="btn sm primary"
            disabled={busy !== null}
            aria-busy={busy === "start" || undefined}
            onClick={() => void start()}
          >
            {busy === "start" ? <span className="spin" aria-hidden="true" /> : <Icon name="unlock" cls="xs" />}
            <span>{busy === "start" ? t("stepUp.starting") : t("auth.stepUpUnlockNow")}</span>
          </button>
        ) : null}
      </div>

      {challenge ? (
        <form className="auth-stepup-form" onSubmit={(e) => void verify(e)}>
          <label htmlFor={inputId} className="auth-stepup-hint">
            {challenge.code ? t("stepUp.codeLocalHint", { code: challenge.code }) : t("stepUp.codeCheckHostHint")}
          </label>
          <div className="auth-relay-row">
            <input
              id={inputId}
              className="input mono"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={16}
              placeholder={t("stepUp.codePlaceholder")}
              value={code}
              disabled={busy === "verify"}
              onChange={(e) => {
                setCode(e.currentTarget.value);
                if (error) setError("");
              }}
            />
            <button
              type="submit"
              className="btn sm primary"
              disabled={busy === "verify" || code.trim().length < 6}
              aria-busy={busy === "verify" || undefined}
            >
              {busy === "verify" ? <span className="spin" aria-hidden="true" /> : <Icon name="check" cls="xs" />}
              <span>{busy === "verify" ? t("stepUp.verifying") : t("stepUp.verifyBtn")}</span>
            </button>
            <button
              type="button"
              className="btn sm ghost"
              disabled={busy !== null}
              onClick={() => {
                setChallenge(null);
                setCode("");
                setError("");
              }}
            >
              {t("common.cancel")}
            </button>
          </div>
        </form>
      ) : null}

      {error ? (
        <div className="notice err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{error}</span>
        </div>
      ) : null}
    </section>
  );
}
