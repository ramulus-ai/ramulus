// Unified remote-only (`ramulus.app` / unpaired mobile) start surface.
// Put local startup alongside the existing-device path. Phone and tablet users
// can install the client and pair without being asked to run a terminal.
import "./remote-start.css";
import { DEFAULT_COMPANION_APPEARANCE, officialWebAppChannel, RAMULUS_URLS, ramulusSiteUrl } from "@ramulus/core";
import { useEffect, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useLocale, useT } from "../i18n.tsx";
import { BrandMark, Icon } from "../icons.tsx";
import { activeCloudUser, freshDirectorySession, useCloudAccountState } from "../model/use-cloud-account.ts";
import { WelcomeSignIn } from "../onboarding/WelcomeSignIn.tsx";
import { copyClientText, openExternalUrl } from "../platform-io.ts";
import { GitHubMark, openCloudSignInDialog } from "../settings/host/cloud-signin-lazy.tsx";
import { useShell } from "../shell/context.ts";
import { getDefaultDeviceName, triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { useWebAppInstallation } from "../shell/window-actions.ts";
import { deferredSurface, isChunkLoadError } from "../ui/lazy-chunk.tsx";
import { CloudSandboxCard } from "./CloudSandboxCard.tsx";
import { hasCloudRoute, pairCloudHostWithReview, recheckCloudHost } from "./cloud-host-setup.ts";
import { useCloudHostName } from "./display-names.ts";
import { RemoteStartIcon } from "./RemoteStartIcon.tsx";

function RemoteBrand() {
  const api = useShell();
  return <BrandMark size={72} nightly={api.platform.distribution === "nightly"} />;
}

// The cached connection page must still work offline before the artwork has loaded once.
const RemoteMascot = deferredSurface(
  async () => {
    try {
      const { WelcomeMascot } = await import("../onboarding/WelcomeMascot.tsx");
      return { default: WelcomeMascot };
    } catch (error) {
      if (!isChunkLoadError(error)) throw error;
      return { default: RemoteBrand };
    }
  },
  <RemoteBrand />,
);

// `pwa --pair` re-pairs the current browser even when the launcher previously opened a different profile.
// Default to the stable npm package (`ramulus-ai`); switch to `@beta` on official preview origins (`beta.ramulus.app`).
function localStartCommand(): string {
  const channel = typeof window !== "undefined" ? officialWebAppChannel(window.location?.hostname) : null;
  return channel === "beta"
    ? "npx --yes --ignore-scripts ramulus-ai@beta pwa --pair"
    : "npx --yes --ignore-scripts ramulus-ai pwa --pair";
}

function LocalStart({ guide }: { guide: string }) {
  const api = useShell();
  const t = useT();
  const startCommand = localStartCommand();
  const [attempt, setAttempt] = useState<{ result: "copied" | "manual" } | null>(null);
  const result = attempt?.result;
  const watch = api.platform.webApp?.watchLocalPairing;
  useEffect(() => {
    if (attempt) return watch?.();
  }, [attempt, watch]);
  const copy = async () => {
    triggerHaptic(api.platform, api.ui, "selection");
    setAttempt({ result: (await copyClientText(startCommand, api.platform)) ? "copied" : "manual" });
  };
  return (
    <section className="rs-local" data-remote-path="npm" aria-label={t("remoteStart.runHere")}>
      <div className="rs-local-head">
        <b>{t("remoteStart.runHere")}</b>
        <button type="button" className="btn sm ghost" onClick={() => openExternalUrl(guide, api.platform)}>
          {t("remoteStart.npmGuide")} <Icon name="arrowDiag" cls="xs" />
        </button>
      </div>
      <div className="rs-command">
        <code onCopy={() => setAttempt({ result: "copied" })}>{startCommand}</code>
        <button
          type="button"
          className="btn sm"
          data-act="copy-start"
          aria-label={t("remoteStart.cliCopy")}
          title={t("remoteStart.cliCopy")}
          onClick={() => void copy()}
        >
          <Icon name={result === "copied" ? "check" : "copy"} cls="sm" />
        </button>
      </div>
      <p aria-live="polite">
        {!result ? (
          t("remoteStart.requirements")
        ) : (
          <>
            <b>{t(result === "copied" ? "remoteStart.cliCopied" : "remoteStart.copyManually")}</b>{" "}
            {t("remoteStart.afterCopy")}
          </>
        )}
      </p>
    </section>
  );
}

function ActionLabel({ full, short }: { full: string; short: string }) {
  return (
    <>
      <span className="rs-action-full">{full}</span>
      <span className="rs-action-short">{short}</span>
    </>
  );
}

export interface RemoteStartSurfaceProps {
  variant: "stage" | "mobile" | "onboarding";
}

export function RemoteStartSurface({ variant }: RemoteStartSurfaceProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const env = useDeviceEnvironment();
  const installation = useWebAppInstallation();
  const cloudAcct = useCloudAccountState();
  const cloudUser = activeCloudUser(cloudAcct);
  const [cloudConnectingId, setCloudConnectingId] = useState<string | null>(null);

  const canPairRemote = Boolean(api.platform.remoteHosts);
  const pairCloudHost = api.platform.remoteHosts?.pairCloudHost;
  const canScanQr = typeof api.platform.device?.scanQrCode === "function";
  const demoMode = api.platform.demoMode;
  const cloudName = useCloudHostName(cloudAcct.hosts);
  const onlineCloudHosts = cloudUser ? cloudAcct.hosts.filter((h) => h.online) : [];
  const quickCloudHosts = onlineCloudHosts.length > 0 ? onlineCloudHosts : cloudUser ? cloudAcct.hosts : [];

  const osLabel =
    env.os === "macos" ? "macOS" : env.os === "windows" ? "Windows" : env.os === "linux" ? "Linux" : "Desktop";
  const isMobileForm =
    api.platform.kind === "mobile" || env.formFactor !== "desktop" || env.os === "ios" || env.os === "android";
  const nightly = api.platform.distribution === "nightly";
  const downloadUrl = nightly ? RAMULUS_URLS.downloadNightly : ramulusSiteUrl("/download/", locale);
  const quickstartUrl = ramulusSiteUrl("/docs/getting-started/quickstart/", locale);
  const websiteUrl = ramulusSiteUrl("/", locale);

  const connectCloudHost = async (entry: (typeof cloudAcct.hosts)[number]) => {
    if (!pairCloudHost || cloudConnectingId) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setCloudConnectingId(entry.hostId);
    try {
      if (!hasCloudRoute(entry)) return await recheckCloudHost(api, entry);
      const fresh = await freshDirectorySession(cloudAcct, entry);
      if (!fresh) {
        openCloudSignInDialog(api);
        return;
      }
      await pairCloudHostWithReview(
        api,
        pairCloudHost,
        entry,
        fresh.accessToken,
        getDefaultDeviceName(env.os, env.formFactor),
      );
      api.overlays.toast(t("cloudAccount.connectedHostToast", { name: cloudName(entry) }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setCloudConnectingId(null);
    }
  };

  const openPairDialog = () => {
    triggerHaptic(api.platform, api.ui, "selection");
    void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api));
  };

  const copyInstallInfo = async (value: string, success: string) => {
    triggerHaptic(api.platform, api.ui, "selection");
    const copied = await copyClientText(value, api.platform);
    api.overlays.toast(copied ? success : t("common.copyFailed"), { kind: copied ? "ok" : "err" });
  };

  const handleCopyDesktopLink = () => void copyInstallInfo(downloadUrl, t("remoteStart.desktopLinkCopied"));

  const handleEnterDemo = () => {
    if (!demoMode) return;
    triggerHaptic(api.platform, api.ui, "selection");
    if (variant === "onboarding") api.closeOnboarding(false);
    demoMode.enter();
  };

  const repositoryLink = (
    <button
      type="button"
      className="btn sm ghost"
      data-act="remote-open-repository"
      onClick={() => {
        triggerHaptic(api.platform, api.ui, "selection");
        openExternalUrl(RAMULUS_URLS.github, api.platform);
      }}
    >
      <GitHubMark size={16} />
      <span>{t("about.githubOpen")}</span>
    </button>
  );

  const localStart = !isMobileForm && !nightly ? <LocalStart guide={`${quickstartUrl}#npm`} /> : null;
  const installLabel = installation.offerLabel;
  const installInList = variant !== "onboarding" && !cloudUser;
  const install = installLabel ? (
    <button
      type="button"
      className={installInList ? "rs-option" : "btn"}
      data-act="install-web-app"
      aria-label={installLabel}
      disabled={installation.state === "prompting"}
      onClick={installation.install}
    >
      {installInList ? (
        <>
          <span className="rs-tile">
            <Icon name="download" />
          </span>
          <span>{installLabel}</span>
          <Icon name="arrowR" cls="sm" />
        </>
      ) : (
        <>
          <Icon name="download" cls="sm" />
          <ActionLabel full={installLabel} short={t("webApp.installAction")} />
        </>
      )}
    </button>
  ) : null;

  // Compact variant embedded inside Onboarding's ConnectStep disclosure for visitors without a computer Host yet.
  if (variant === "onboarding") {
    return (
      <div className="rs-onboarding-stack" data-remote-start="onboarding">
        <div className="rs-onboarding-install">
          {localStart}
          <p>
            {isMobileForm ? t("remoteStart.newUserSubMobile") : t("remoteStart.newUserSubDesktop", { os: osLabel })}
          </p>
          <div className="rs-card-acts">
            {install}
            <button
              type="button"
              className="btn sm primary"
              data-act="ob-get-desktop"
              onClick={() => openExternalUrl(downloadUrl, api.platform)}
            >
              <Icon name="download" cls="xs" />
              <span>
                {isMobileForm ? t("remoteStart.downloadDesktop") : t("remoteStart.downloadForOs", { os: osLabel })}
              </span>
            </button>
            {isMobileForm ? (
              <button type="button" className="btn sm ghost" onClick={handleCopyDesktopLink}>
                <Icon name="copy" cls="xs" />
                <span>{t("remoteStart.copyDesktopLink")}</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => openExternalUrl(quickstartUrl, api.platform)}
              >
                <Icon name="externalLink" cls="xs" />
                <span>{t("remoteStart.quickstartDocs")}</span>
              </button>
            )}
            {demoMode && !demoMode.active ? (
              <button type="button" className="btn sm" data-act="remote-enter-demo" onClick={handleEnterDemo}>
                <Icon name="play" cls="xs" />
                <span>{t("remoteStart.tryDemo")}</span>
              </button>
            ) : null}
            {repositoryLink}
          </div>
        </div>
        <CloudSandboxCard compact />
      </div>
    );
  }

  const isMobileVariant = variant === "mobile";
  const welcome = t(nightly ? "nightly.firstRun.title" : "remoteStart.heroTitle");
  const Title = isMobileVariant ? "h2" : "h3";
  const hero = (
    <header className="rs-hero" data-remote-path="existing">
      <div className="rs-portrait">
        <RemoteMascot appearance={DEFAULT_COMPANION_APPEARANCE} />
      </div>
      <Title>{welcome}</Title>
      <p>{t("remoteStart.heroBody")}</p>
      {cloudUser ? (
        <div className="rs-connect">
          {install}
          <button
            type="button"
            className="btn ghost"
            data-act={isMobileVariant ? "mob-ramulus-account" : "stage-ramulus-account"}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              api.openSettings("account");
            }}
          >
            <Icon name="user" cls="sm" />
            <span>{t("cloudAccount.manageAccount")}</span>
          </button>
        </div>
      ) : cloudAcct.hostStatus?.enabled !== false ? (
        <WelcomeSignIn
          controlPlaneUrl={cloudAcct.hostStatus?.controlPlaneUrl}
          hint={t(canPairRemote ? "remoteStart.accountHint" : "ob.welcome.accountHint")}
        />
      ) : null}
    </header>
  );

  const paths = (
    <div className="rs-paths">
      <div className="rs-options">
        {canPairRemote ? (
          <button
            type="button"
            className="rs-option"
            data-remote-path="pair"
            data-act={isMobileVariant ? "pair-remote-host" : "stage-pair-remote-host"}
            onClick={openPairDialog}
          >
            <span className="rs-tile is-link">
              {canScanQr ? <Icon name="camera" cls="sm" /> : <RemoteStartIcon name="devices" />}
            </span>
            <span>{t(canScanQr ? "ob.connect.scanQr" : "remoteStart.pairComputer")}</span>
            <Icon name="arrowR" cls="sm" />
          </button>
        ) : null}
        {pairCloudHost &&
          quickCloudHosts.slice(0, 3).map((entry) => (
            <button
              key={entry.hostId}
              type="button"
              className="rs-option"
              data-act={isMobileVariant ? "mob-cloud-connect" : "stage-cloud-connect"}
              disabled={cloudConnectingId !== null}
              onClick={() => void connectCloudHost(entry)}
            >
              <span className="rs-tile is-link">
                <Icon name={hasCloudRoute(entry) ? "bolt" : "reload"} cls="sm" />
              </span>
              <span>
                {cloudConnectingId === entry.hostId
                  ? t(hasCloudRoute(entry) ? "cloudAccount.hostConnecting" : "cloudAccount.checkingHost")
                  : t(hasCloudRoute(entry) ? "cloudAccount.connectNamed" : "cloudAccount.checkNamed", {
                      name: cloudName(entry),
                    })}
              </span>
              <Icon name="arrowR" cls="sm" />
            </button>
          ))}
        {demoMode && !demoMode.active ? (
          <button type="button" className="rs-option" data-act="remote-enter-demo" onClick={handleEnterDemo}>
            <span className="rs-tile">
              <RemoteStartIcon name="sample" />
            </span>
            <span>{t("remoteStart.sampleProject")}</span>
            <Icon name="arrowR" cls="sm" />
          </button>
        ) : null}
        {installInList ? install : null}
        <button
          type="button"
          className="rs-option"
          data-remote-path="install"
          data-act="stage-get-desktop"
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            openExternalUrl(downloadUrl, api.platform);
          }}
        >
          <span className="rs-tile">
            <RemoteStartIcon name="desktop" />
          </span>
          <span>
            {isMobileForm ? t("remoteStart.downloadDesktop") : t("remoteStart.downloadForOs", { os: osLabel })}
          </span>
          <Icon name="arrowDiag" cls="sm" />
        </button>
        {isMobileForm ? (
          <button type="button" className="rs-option" onClick={handleCopyDesktopLink}>
            <span className="rs-tile is-link">
              <Icon name="link" />
            </span>
            <span>{t("remoteStart.copyDesktopLink")}</span>
            <Icon name="copy" cls="sm" />
          </button>
        ) : null}
        <CloudSandboxCard />
      </div>
      {localStart}

      <footer className="rs-links">
        <button
          type="button"
          className="btn ghost"
          data-act="open-connect-guide"
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            api.openOnboarding("connect");
          }}
        >
          <RemoteStartIcon name="guide" size={16} />
          <span>{t("conn.openGuide")}</span>
        </button>
        {!isMobileForm ? (
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              openExternalUrl(websiteUrl, api.platform);
            }}
          >
            <Icon name="globe" cls="sm" />
            <span>{t("about.websiteCta")}</span>
          </button>
        ) : null}
        {repositoryLink}
        {isMobileForm && !nightly ? (
          <button
            type="button"
            className="btn ghost"
            onClick={() => openExternalUrl(`${quickstartUrl}#npm`, api.platform)}
          >
            {t("remoteStart.npmGuide")}
          </button>
        ) : null}
      </footer>
    </div>
  );
  const content = (
    <div className="rs-layout">
      {hero}
      {paths}
    </div>
  );

  if (isMobileVariant) {
    return (
      <section className="mob-nohost-card" aria-label={welcome}>
        {content}
      </section>
    );
  }

  return (
    <div className="stage-empty" data-local-host-phase="no_host">
      <div className="rs-stage-wrap">{content}</div>
    </div>
  );
}
