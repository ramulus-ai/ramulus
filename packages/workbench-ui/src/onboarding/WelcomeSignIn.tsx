import "./welcome.css";
import type { CloudOAuthProvider } from "@ramulus/core";
import { useId, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { GitHubMark, GoogleMark } from "../settings/host/cloud-signin-lazy.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";

const WELCOME_OAUTH_PROVIDERS = [
  { id: "github", name: "GitHub", label: "cloudAccount.continueGithub", Mark: GitHubMark },
  { id: "google", name: "Google", label: "cloudAccount.continueGoogle", Mark: GoogleMark },
] as const;

export function WelcomeSignIn({ controlPlaneUrl, hint }: { controlPlaneUrl: string | null | undefined; hint: string }) {
  const api = useShell();
  const t = useT();
  const hintId = useId();
  const [pending, setPending] = useState<CloudOAuthProvider | "email" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const signIn = async (provider: CloudOAuthProvider | "email") => {
    if (pending) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setPending(provider);
    setError(null);
    try {
      const { openCloudSignInDialog, startCloudOAuthProvider } = await import("../settings/host/CloudSignInDialog.tsx");
      if (provider === "email") openCloudSignInDialog(api, { emailOnly: true });
      else await startCloudOAuthProvider(api, provider, { controlPlaneUrl });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="welcome-account">
      <fieldset className="welcome-providers" aria-describedby={hintId} aria-disabled={pending !== null}>
        <legend>
          {t("cloudAccount.signInCta")}
          <span className="tag">{t("cloudAccount.optionalBadge")}</span>
        </legend>
        {WELCOME_OAUTH_PROVIDERS.map(({ id, name, label, Mark }) => (
          <button
            key={id}
            type="button"
            className="btn"
            aria-label={t(label)}
            aria-busy={pending === id}
            onClick={() => void signIn(id)}
          >
            {pending === id ? <span className="spin" aria-hidden="true" /> : <Mark size={16} />}
            {name}
          </button>
        ))}
        <button
          type="button"
          className="btn"
          aria-label={t("cloudAccount.continueEmail")}
          aria-haspopup="dialog"
          aria-busy={pending === "email"}
          onClick={() => void signIn("email")}
        >
          {pending === "email" ? <span className="spin" aria-hidden="true" /> : <Icon name="at" cls="sm" />}
          {t("cloudAccount.emailShort")}
        </button>
      </fieldset>
      <span id={hintId}>{hint}</span>
      {error ? (
        <div className="notice err" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
