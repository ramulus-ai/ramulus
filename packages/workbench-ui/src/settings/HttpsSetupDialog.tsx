import { configuredTailscaleOrigin } from "@ramulus/core";
// Guided HTTPS connection dialog for Web/H5 and Host Remote Access.
// Supports a one-time per-device auto-prompt on plain-HTTP remote Web origins:
// once dismissed or rejected on a machine, it never auto-opens again unless manually triggered.
import "../styles/settings-pages.css";
import { isLoopbackHostname, type RemoteAccessStatus } from "@ramulus/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openExternalUrl } from "../platform-io.ts";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import type { UiStore } from "../state/ui-store.ts";
import { WizardHead, WizardOptionCard, WizardOptionGroup, WizardSection } from "../ui/Wizard.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { CommandLine } from "./controls.tsx";
import { peekRemoteAccessStatus, primeRemoteAccessStatus } from "./host/remote-access-resource.ts";
import { StepUpInlinePanel } from "./host/StepUpInlinePanel.tsx";
import { canStartServe, serveNotice } from "./host/tailscale-status.ts";

export const HTTPS_PROMPT_DISMISSED_HINT = "web.httpsPromptDismissed";
const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";

type HttpsMethod = "tailscale" | "http";

export function isHttpsPromptDismissed(seenHints: Readonly<Record<string, boolean>>): boolean {
  return Boolean(seenHints[HTTPS_PROMPT_DISMISSED_HINT]);
}

export function markHttpsPromptDismissed(ui: UiStore): void {
  if (ui.getState().seenHints[HTTPS_PROMPT_DISMISSED_HINT]) return;
  ui.getState().set((s) => ({
    seenHints: { ...s.seenHints, [HTTPS_PROMPT_DISMISSED_HINT]: true },
  }));
}

/** Resolves the highest-priority trusted non-loopback HTTPS origin reported by the Host. */
export function resolveHttpsAddress(status: RemoteAccessStatus | null): string | null {
  if (!status) return null;
  const candidates = [
    status.tailscale.httpsServeActive ? status.tailscale.suggestedOrigin : null,
    configuredTailscaleOrigin(status),
    status.config.lanOrigin,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:" && !url.username && !url.password && !isLoopbackHostname(url.hostname)) {
        return url.origin;
      }
    } catch {
      // Skip malformed origins reported from an older Host.
    }
  }
  return null;
}

function isTailscaleDomainUrl(url: string | null): boolean {
  if (!url) return false;
  try {
    return new URL(url).hostname.toLowerCase().endsWith(".ts.net");
  } catch {
    return false;
  }
}

function initialMethodForStatus(status: RemoteAccessStatus | null): HttpsMethod {
  if (!status) return "tailscale";
  if (status.tailscale.httpsServeActive || status.tailscale.running || status.config.tailscaleOrigin) {
    return "tailscale";
  }
  if (!status.tailscale.installed) return "http";
  return "tailscale";
}

export function HttpsSetupBody({
  auto = false,
  fromHostSettings = false,
  initialStatus = null,
  close,
}: {
  auto?: boolean;
  fromHostSettings?: boolean;
  initialStatus?: RemoteAccessStatus | null;
  close: () => void;
}) {
  const api = useShell();
  const t = useT();
  const client = api.host.client;
  const isWeb = api.platform.kind === "web";
  const alreadyOnHostSettings = fromHostSettings || api.ui.getState().settings === "host";

  const cached = initialStatus ?? peekRemoteAccessStatus(api.host);
  const [status, setStatus] = useState<RemoteAccessStatus | null>(cached);
  const [loading, setLoading] = useState(!cached && Boolean(client.getRemoteAccess));
  const [method, setMethod] = useState<HttpsMethod>(() => initialMethodForStatus(cached));
  const [methodTouched, setMethodTouched] = useState(false);
  const [canMutateHost, setCanMutateHost] = useState(!isWeb);
  const [busy, setBusy] = useState<"tailscale" | null>(null);
  const [error, setError] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const mountedRef = useRef(true);
  const methodTouchedRef = useRef(methodTouched);
  methodTouchedRef.current = methodTouched;
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const refreshStatus = useCallback(
    async (fresh = true) => {
      if (!client.getRemoteAccess) return null;
      setLoading(true);
      try {
        const next = await client.getRemoteAccess(undefined, { fresh });
        if (!mountedRef.current) return null;
        primeRemoteAccessStatus(api.host, next);
        setStatus(next);
        setMethod((prev) => (methodTouchedRef.current ? prev : initialMethodForStatus(next)));
        return next;
      } catch {
        // Keep cached status if refresh fails transiently.
        return null;
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [api.host, client],
  );

  useEffect(() => {
    void refreshStatus(true);
  }, [refreshStatus]);

  useEffect(() => {
    if (!isWeb) {
      setCanMutateHost(true);
      return;
    }
    if (!client.getStepUpStatus) {
      setCanMutateHost(false);
      return;
    }
    let active = true;
    void client
      .getStepUpStatus()
      .then((res) => {
        if (active && mountedRef.current) setCanMutateHost(Boolean(res.elevated));
      })
      .catch(() => {
        if (active && mountedRef.current) setCanMutateHost(false);
      });
    return () => {
      active = false;
    };
  }, [client, isWeb]);

  const readyAddress = resolveHttpsAddress(status);
  const hostPort = status?.lan.port && status.lan.port > 0 ? status.lan.port : 4317;
  const ts = status?.tailscale ?? null;
  const lockedTs = Boolean(status?.envLocked.tailscaleOrigin);
  const notice = serveNotice(status, t);
  const serveCmd = !lockedTs && !notice ? ts?.recommendedServeCommand : null;

  const selectMethod = (next: HttpsMethod) => {
    setMethodTouched(true);
    setMethod(next);
    if (error) setError("");
  };

  const copyAddress = (url: string) => {
    void writeClipboardText(url).then((ok) => {
      if (!mountedRef.current || !ok) return;
      setCopiedUrl(true);
      triggerHaptic(api.platform, api.ui, "selection");
      api.overlays.toast(t("webApp.httpsGuide.urlCopied"), { kind: "ok" });
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedUrl(false);
      }, 1800);
    });
  };

  const handleEnableTailscaleServe = async () => {
    if (!client.enableTailscaleServe || busy || !canStartServe(ts) || lockedTs) return;
    setBusy("tailscale");
    setError("");
    try {
      const next = await client.enableTailscaleServe();
      if (!mountedRef.current) return;
      primeRemoteAccessStatus(api.host, next);
      setStatus(next);
      if (!next.tailscale.httpsServeActive) {
        setError(serveNotice(next, t) ?? t("remoteAccess.serveUnknown"));
        return;
      }
      triggerHaptic(api.platform, api.ui, "success");
      api.overlays.toast(t("remoteAccess.tailscaleServeEnabledToast"), { kind: "ok" });
    } catch (err) {
      if (mountedRef.current) setError(formatUserError(err, t));
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleDecline = () => {
    if (auto) markHttpsPromptDismissed(api.ui);
    close();
  };

  const openHostSettings = () => {
    if (auto) markHttpsPromptDismissed(api.ui);
    close();
    api.openSettings("host");
  };

  const tailscaleBadge = ts?.httpsServeActive
    ? t("webApp.httpsGuide.optTailscaleBadgeReady")
    : canStartServe(ts) && !lockedTs
      ? t("webApp.httpsGuide.optTailscaleBadgeOneClick")
      : t("webApp.httpsGuide.optTailscaleBadgeOptional");

  return (
    <div className="wiz-form https-guide-form">
      <div className="wiz-body">
        <WizardHead
          title={t("webApp.httpsGuide.title")}
          sub={status?.lan.port ? t("webApp.httpsGuide.sub", { port: hostPort }) : t("webApp.httpsGuide.subGeneric")}
        />

        {readyAddress ? (
          <div className="https-guide-ready">
            <div className="https-guide-ready-head">
              <span className="https-guide-ready-ic" aria-hidden="true">
                <Icon name="shield" cls="sm" />
              </span>
              <div className="https-guide-ready-copy">
                <b>{t("webApp.httpsGuide.readyTitle")}</b>
                <span className="set-sub">{t("webApp.httpsGuide.readySub")}</span>
              </div>
            </div>
            <div className="https-guide-url-bar">
              <bdi className="mono ell" title={readyAddress}>
                {readyAddress}
              </bdi>
              <button
                type="button"
                className={`btn xs ghost${copiedUrl ? " copied" : ""}`}
                onClick={() => copyAddress(readyAddress)}
              >
                <Icon name={copiedUrl ? "check" : "copy"} cls="xs" />
                <span>{copiedUrl ? t("host.invite.copiedBtn") : t("webApp.httpsGuide.copyUrl")}</span>
              </button>
            </div>
            {isTailscaleDomainUrl(readyAddress) ? (
              <span className="set-sub https-guide-ready-note">{t("webApp.httpsGuide.readyTsNote")}</span>
            ) : null}
          </div>
        ) : null}

        <WizardOptionGroup mode="radio" label={t("webApp.httpsGuide.chooseLabel")}>
          <WizardOptionCard
            compact
            icon="link"
            title={t("webApp.httpsGuide.optTailscaleTitle")}
            badge={tailscaleBadge}
            description={t("webApp.httpsGuide.optTailscaleDesc")}
            selected={method === "tailscale"}
            onSelect={() => selectMethod("tailscale")}
          />
          <WizardOptionCard
            compact
            icon="server"
            title={t("webApp.httpsGuide.optHttpTitle")}
            description={t("webApp.httpsGuide.optHttpDesc")}
            selected={method === "http"}
            onSelect={() => selectMethod("http")}
          />
        </WizardOptionGroup>

        {method === "tailscale" ? (
          <WizardSection title={t("webApp.httpsGuide.optTailscaleTitle")}>
            {loading && !ts ? (
              <span className="set-sub">{t("webApp.checkingHttps")}</span>
            ) : ts?.httpsServeActive && ts.suggestedOrigin ? (
              <div className="https-guide-detail">
                <span className="https-guide-status">{t("remoteAccess.tailscaleServeActive")}</span>
                <code className="https-guide-origin mono ell" title={ts.suggestedOrigin}>
                  {ts.suggestedOrigin}
                </code>
              </div>
            ) : notice || (ts?.running && ts.dnsName) ? (
              <div className="https-guide-detail">
                {notice ? (
                  <span className="set-sub" role="status">
                    {notice}
                  </span>
                ) : null}
                {lockedTs ? <span className="set-sub">{t("remoteAccess.envLocked")}</span> : null}
                {canStartServe(ts) && canMutateHost && !lockedTs && client.enableTailscaleServe ? (
                  <div className="https-guide-actions">
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={busy !== null || loading}
                      aria-busy={busy === "tailscale" || undefined}
                      onClick={() => void handleEnableTailscaleServe()}
                    >
                      {busy === "tailscale" ? (
                        <span className="spin" aria-hidden="true" />
                      ) : (
                        <Icon name="sparkles" cls="xs" />
                      )}
                      <span>
                        {busy === "tailscale"
                          ? t("remoteAccess.tailscaleEnablingServe")
                          : t(
                              ts?.serveIssue === "repairable"
                                ? "remoteAccess.serveRepair"
                                : "remoteAccess.tailscaleEnableServe",
                            )}
                      </span>
                    </button>
                  </div>
                ) : null}
                {notice && client.getRemoteAccess ? (
                  <div className="https-guide-actions">
                    <button
                      type="button"
                      className="btn sm"
                      disabled={loading || busy !== null}
                      onClick={() => {
                        setError("");
                        void refreshStatus();
                      }}
                    >
                      <Icon name="reload" cls="xs" />
                      {t("right.refresh")}
                    </button>
                  </div>
                ) : null}
                {serveCmd ? (
                  <>
                    <span className="set-sub">
                      {canMutateHost
                        ? t("remoteAccess.tailscaleServeCmdHint")
                        : t("webApp.httpsGuide.optTailscaleNeedUnlock")}
                    </span>
                    <CommandLine command={serveCmd} />
                  </>
                ) : null}
              </div>
            ) : ts?.installed ? (
              <div className="https-guide-detail">
                <span className="set-sub">{t("webApp.httpsGuide.optTailscaleNotRunning")}</span>
              </div>
            ) : (
              <div className="https-guide-detail">
                <span className="set-sub">{t("webApp.httpsGuide.optTailscaleNotInstalled")}</span>
                <div className="https-guide-actions">
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => openExternalUrl(TAILSCALE_DOWNLOAD_URL, api.platform)}
                  >
                    <Icon name="externalLink" cls="xs" />
                    <span>{t("webApp.httpsGuide.optTailscaleDownload")}</span>
                  </button>
                </div>
              </div>
            )}
          </WizardSection>
        ) : (
          <WizardSection title={t("webApp.httpsGuide.optHttpTitle")}>
            <div className="https-guide-detail">
              <span className="set-sub">{t("webApp.httpsGuide.optHttpDetail", { port: hostPort })}</span>
            </div>
          </WizardSection>
        )}

        {isWeb && !canMutateHost && method === "tailscale" ? (
          <StepUpInlinePanel
            client={client}
            compact
            title={t("webApp.httpsGuide.inlineUnlockTitle")}
            description={t("webApp.httpsGuide.inlineUnlockSub")}
            onUnlocked={() => {
              setCanMutateHost(true);
              void refreshStatus(true);
            }}
          />
        ) : null}

        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </div>
        ) : null}

        {auto ? <p className="https-guide-auto-hint">{t("webApp.httpsGuide.declineHint")}</p> : null}
      </div>

      <div className="dlg-f wiz-f https-guide-foot">
        <button type="button" className="btn ghost" onClick={handleDecline}>
          {auto ? t("webApp.httpsGuide.declineAuto") : t("common.close")}
        </button>
        <span className="sp" />
        {readyAddress ? (
          <a
            className="btn primary"
            href={readyAddress}
            target="_blank"
            rel="noreferrer"
            onClick={() => {
              if (auto) markHttpsPromptDismissed(api.ui);
            }}
          >
            <Icon name="globe" cls="xs" />
            <span>{t("webApp.openHttps")}</span>
          </a>
        ) : !alreadyOnHostSettings ? (
          <button type="button" className="btn" onClick={openHostSettings}>
            <Icon name="gear" cls="xs" />
            <span>{t("webApp.httpsGuide.openHostSettings")}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Opens the guided HTTPS setup dialog.
 * When `auto: true`, closing or rejecting the dialog by any means permanently marks
 * `seenHints["web.httpsPromptDismissed"] = true` on this device so it never auto-opens again.
 */
export function openHttpsSetupDialog(
  api: ShellApi,
  options?: { auto?: boolean; fromHostSettings?: boolean; initialStatus?: RemoteAccessStatus | null },
): () => void {
  const auto = options?.auto === true;
  return api.overlays.dialog(
    (close) => (
      <HttpsSetupBody
        auto={auto}
        fromHostSettings={options?.fromHostSettings === true}
        initialStatus={options?.initialStatus ?? null}
        close={close}
      />
    ),
    {
      title: api.t("remoteAccess.httpsGuideBtn"),
      cls: "wiz https-guide-dlg",
      ...(auto
        ? {
            onClose: () => {
              markHttpsPromptDismissed(api.ui);
            },
          }
        : {}),
    },
  );
}
