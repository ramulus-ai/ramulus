// Unified remote-only (`ramulus.app` / unpaired mobile) start surface.
// Splits visitors cleanly into two clear paths:
//   1. Existing Ramulus Host owners -> 1-click Ramulus Account connect or QR / invite pairing.
//   2. First-time visitors without a local download -> OS-aware Desktop install / source CLI guide,
//      optional zero-install Interactive Browser Demo, and Cloud Hosted Sandbox Host reservation.
import "./remote-start.css";
import { RAMULUS_URLS, ramulusSiteUrl } from "@ramulus/core";
import { useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { BrandMark, Icon } from "../icons.tsx";
import { activeCloudUser, ensureFreshCloudSession, useCloudAccountState } from "../model/use-cloud-account.ts";
import { copyClientText, openExternalUrl } from "../platform-io.ts";
import { GitHubMark, openCloudSignInDialog } from "../settings/host/cloud-signin-lazy.tsx";
import { useShell } from "../shell/context.ts";
import { getDefaultDeviceName, triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { CloudSandboxCard } from "./CloudSandboxCard.tsx";
import { RemoteStartIcon } from "./RemoteStartIcon.tsx";

const SOURCE_QUICKSTART_CMD = `git clone ${RAMULUS_URLS.github}.git && cd ramulus && pnpm install --frozen-lockfile && pnpm dev`;

function detectVisitorOsLabel(envOs: string): { isDesktopOs: boolean; label: string } {
  if (envOs === "macos") return { isDesktopOs: true, label: "macOS" };
  if (envOs === "windows") return { isDesktopOs: true, label: "Windows" };
  if (envOs === "linux") return { isDesktopOs: true, label: "Linux" };
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent || "";
    if (/iPhone|iPad|iPod|Android/i.test(ua)) return { isDesktopOs: false, label: "Desktop" };
    if (/Mac/i.test(ua)) return { isDesktopOs: true, label: "macOS" };
    if (/Win/i.test(ua)) return { isDesktopOs: true, label: "Windows" };
    if (/Linux/i.test(ua)) return { isDesktopOs: true, label: "Linux" };
  }
  return { isDesktopOs: false, label: "Desktop" };
}

export interface RemoteStartSurfaceProps {
  variant: "stage" | "mobile" | "onboarding";
}

export function RemoteStartSurface({ variant }: RemoteStartSurfaceProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const env = useDeviceEnvironment();
  const cloudAcct = useCloudAccountState();
  const cloudUser = activeCloudUser(cloudAcct);
  const [cloudConnectingId, setCloudConnectingId] = useState<string | null>(null);

  const canPairRemote = Boolean(api.platform.remoteHosts);
  const pairCloudHost = api.platform.remoteHosts?.pairCloudHost;
  const canScanQr = typeof api.platform.device?.scanQrCode === "function";
  const demoMode = api.platform.demoMode;
  const onlineCloudHosts = cloudUser ? cloudAcct.hosts.filter((h) => h.online) : [];
  const quickCloudHosts = onlineCloudHosts.length > 0 ? onlineCloudHosts : cloudUser ? cloudAcct.hosts : [];

  const osInfo = detectVisitorOsLabel(env.os);
  const isMobileForm = variant === "mobile" || env.formFactor === "phone" || !osInfo.isDesktopOs;
  const downloadUrl = RAMULUS_URLS.githubReleases;
  const quickstartUrl = ramulusSiteUrl("/docs/getting-started/quickstart/", locale);
  const websiteUrl = ramulusSiteUrl("/", locale);

  const connectCloudHost = async (entry: (typeof cloudAcct.hosts)[number]) => {
    if (!pairCloudHost || cloudConnectingId) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setCloudConnectingId(entry.hostId);
    try {
      const fresh = await ensureFreshCloudSession();
      if (!fresh) {
        openCloudSignInDialog(api);
        return;
      }
      await pairCloudHost(entry, fresh.accessToken, variant === "mobile" ? "Ramulus Mobile" : getDefaultDeviceName());
      api.overlays.toast(t("cloudAccount.connectedHostToast", { name: entry.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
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

  const cliDisclosure = (
    <Disclosure variant="pill" className="rs-cli-disc" summary={t("remoteStart.cliToggle")}>
      <div className="rs-cli-box">
        <pre className="rs-cli-code">{SOURCE_QUICKSTART_CMD}</pre>
        <div className="rs-cli-foot">
          <button
            type="button"
            className="btn xs"
            onClick={() => void copyInstallInfo(SOURCE_QUICKSTART_CMD, t("remoteStart.cliCopied"))}
          >
            <Icon name="copy" cls="xs" />
            <span>{t("remoteStart.cliCopy")}</span>
          </button>
          <button type="button" className="btn xs ghost" onClick={() => openExternalUrl(quickstartUrl, api.platform)}>
            <Icon name="externalLink" cls="xs" />
            <span>{t("remoteStart.quickstartDocs")}</span>
          </button>
        </div>
      </div>
    </Disclosure>
  );

  // Compact variant embedded inside Onboarding's ConnectStep disclosure for visitors without a computer Host yet.
  if (variant === "onboarding") {
    return (
      <div className="rs-onboarding-stack" data-remote-start="onboarding">
        <div className="rs-onboarding-install">
          <p>
            {isMobileForm
              ? t("remoteStart.newUserSubMobile")
              : t("remoteStart.newUserSubDesktop", { os: osInfo.label })}
          </p>
          <div className="rs-card-acts">
            <button
              type="button"
              className="btn sm primary"
              data-act="ob-get-desktop"
              onClick={() => openExternalUrl(downloadUrl, api.platform)}
            >
              <Icon name="download" cls="xs" />
              <span>
                {isMobileForm ? t("remoteStart.downloadDesktop") : t("remoteStart.downloadForOs", { os: osInfo.label })}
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
          {cliDisclosure}
        </div>
        <CloudSandboxCard compact />
      </div>
    );
  }

  const isMobileVariant = variant === "mobile";
  const Title = isMobileVariant ? "h2" : "h3";
  const content = (
    <>
      <header className="rs-hero">
        <BrandMark className="rs-mark" size={72} />
        <Title>{t("remoteStart.heroTitle")}</Title>
        <p>{t("remoteStart.heroBody")}</p>
        <div className="rs-connect" data-remote-path="existing">
          {cloudUser && pairCloudHost && quickCloudHosts.length > 0 ? (
            quickCloudHosts.slice(0, 3).map((entry) => (
              <button
                key={entry.hostId}
                type="button"
                className="btn primary"
                data-act={isMobileVariant ? "mob-cloud-connect" : "stage-cloud-connect"}
                disabled={cloudConnectingId !== null}
                onClick={() => void connectCloudHost(entry)}
              >
                <Icon name="bolt" cls="sm" />
                <span>
                  {cloudConnectingId === entry.hostId
                    ? t("cloudAccount.hostConnecting")
                    : t("cloudAccount.connectNamed", { name: entry.name })}
                </span>
              </button>
            ))
          ) : !cloudUser ? (
            <button
              type="button"
              className="btn primary"
              data-act={isMobileVariant ? "mob-ramulus-account" : "stage-ramulus-account"}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                openCloudSignInDialog(api);
              }}
            >
              <Icon name="user" cls="sm" />
              <span>{t("cloudAccount.signInCta")}</span>
            </button>
          ) : (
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
          )}
          {canPairRemote ? (
            <button
              type="button"
              className={`btn${cloudUser && !quickCloudHosts.length ? " primary" : ""}`}
              data-act={isMobileVariant ? "pair-remote-host" : "stage-pair-remote-host"}
              onClick={openPairDialog}
            >
              {canScanQr ? <Icon name="camera" cls="sm" /> : <RemoteStartIcon name="devices" size={18} />}
              <span>{t(canScanQr ? "ob.connect.scanQr" : "remoteStart.pairComputer")}</span>
            </button>
          ) : null}
        </div>
      </header>

      <div className="rs-options">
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
            {isMobileForm ? t("remoteStart.downloadDesktop") : t("remoteStart.downloadForOs", { os: osInfo.label })}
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
        {demoMode && !demoMode.active ? (
          <button type="button" className="rs-option" data-act="remote-enter-demo" onClick={handleEnterDemo}>
            <span className="rs-tile">
              <RemoteStartIcon name="sample" />
            </span>
            <span>{t("remoteStart.sampleProject")}</span>
            <Icon name="arrowR" cls="sm" />
          </button>
        ) : null}
        <CloudSandboxCard />
      </div>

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
        {cliDisclosure}
      </footer>
    </>
  );

  if (isMobileVariant) {
    return (
      <section className="mob-nohost-card" aria-label={t("remoteStart.heroTitle")}>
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
