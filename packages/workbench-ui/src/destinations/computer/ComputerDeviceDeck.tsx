// Act 1 · Device Deck: warm, generous-radius spatial gallery of paired Remote Computers & Local Host.
// Surfaces live route/RTT, OS + hardware encoder, active sessions & Handoff alerts, and 1-tap Enter Desktop.
import { type HostSourceSummary, newCommandId } from "@ramulus/client";
import { type BrowserSession, type ComputerSession, splitHostScope } from "@ramulus/core";
import { useEffect, useId, useState } from "react";
import { openComputerWizard } from "../../computer/ComputerWizard.tsx";
import { getSessionThumbnail, subscribeSessionThumbnails } from "../../computer/host-helpers.ts";
import { formatUserError } from "../../errors.ts";
import { runCommand, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { openPairRemoteHostDialog } from "../../settings/host/HostConnections.tsx";
import { useFormTier, useShell, useTabHidden } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { PullToRefresh } from "../../ui/PullToRefresh.tsx";
import { displayHost } from "../../workbench/browser/model.ts";
import { formatRouteLabel, formatRttMs } from "../../workbench/HostChip.tsx";
import { browserKey } from "../../workbench/keys.ts";
import { computerSessionTitle } from "../../workbench/model/runtime-sessions.ts";
import { useComputerDestStore } from "./store.ts";
import { type ComputerHostEntry, useComputerFleet } from "./use-host-computers.ts";

const EMPTY_BROWSERS: readonly BrowserSession[] = [];

interface SessionClosure {
  commandId: string;
  busy: boolean;
}

function osDisplayLabel(platform: string | undefined, arch: string | undefined): string | null {
  if (!platform) return null;
  const os = /darwin|mac/i.test(platform)
    ? "macOS"
    : /win/i.test(platform)
      ? "Windows"
      : /linux/i.test(platform)
        ? "Linux"
        : platform;
  return arch ? `${os} · ${arch}` : os;
}

function encoderLabel(encoders: readonly string[] | undefined): string | null {
  const first = encoders?.[0];
  if (first === undefined) return null;
  if (first === "videotoolbox") return "VideoToolbox";
  if (first === "nvenc") return "NVENC";
  if (first === "vaapi") return "VA-API";
  if (first === "mediafoundation") return "Media Foundation";
  return first;
}

export function ComputerDeviceDeck() {
  const api = useShell();
  const tier = useFormTier();
  const t = useT();
  const sessionLabelId = useId();
  const {
    hosts,
    activeSessions,
    hostSnapshots,
    openingHostKey,
    recoveringHostKey,
    probeHost,
    recoverHostService,
    refreshAll,
    enterSession,
    enterHostDesktop,
  } = useComputerFleet({ probe: true });
  const [recheckingKey, setRecheckingKey] = useState<string | null>(null);
  const [escalatingBrowserId, setEscalatingBrowserId] = useState<string | null>(null);
  const [closures, setClosures] = useState<ReadonlyMap<string, SessionClosure>>(() => new Map());
  const [, setThumbTick] = useState(0);
  const browserSessions = useHostTree((s) => s.browserSessions ?? EMPTY_BROWSERS);
  const tabHidden = useTabHidden();
  const isDeckVisible = useComputerDestStore((s) => s.route.view === "deck") && !tabHidden;

  useEffect(() => {
    if (!isDeckVisible) return;
    setThumbTick((n) => n + 1);
    return subscribeSessionThumbnails(() => setThumbTick((n) => n + 1));
  }, [isDeckVisible]);

  const activeBrowsers = browserSessions.filter((b) => b.state !== "hibernated");
  const handoffBrowsers = activeBrowsers.filter(
    (b) =>
      b.state === "handoff_waiting" || b.handoff?.status === "waiting" || b.handoff?.status === "human_taking_over",
  );
  const handoffSessions = activeSessions.filter((s) => s.state === "handoff_waiting");
  const liveCount = hosts.filter((h) => h.source.enabled && h.source.connection === "live").length;

  const openBrowserSession = (sess: BrowserSession) => {
    api.openTab(browserKey(sess.id), { dest: "workbench" });
  };

  const escalateBrowser = async (sess: BrowserSession) => {
    if (!api.host.client.browser?.escalate) return;
    setEscalatingBrowserId(sess.id);
    try {
      const res = await api.host.client.browser.escalate(sess.id, { width: 1440, height: 900, scale: 2 });
      api.overlays.toast(t("browser.remote.escalated"), { kind: "ok" });
      if (res.computerSessionId) enterSession(res.computerSessionId);
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setEscalatingBrowserId(null);
    }
  };

  const handleRecheck = async (key: string) => {
    if (!api.host.directory) return;
    setRecheckingKey(key);
    try {
      await api.host.directory.recheck(key, { reason: "manual" });
    } finally {
      setRecheckingKey(null);
    }
  };

  const browserSource = (session: BrowserSession) => {
    const { sourceKey } = splitHostScope(session.id);
    return hosts.find(({ source }) => (sourceKey ? source.reference === sourceKey : source.local))?.source;
  };

  const browserTitle = (session: BrowserSession) =>
    session.customTitle || session.title || (session.url ? displayHost(session.url) : t("browser.newTab"));

  const setClosure = (sessionId: string, closure: SessionClosure | null) => {
    setClosures((previous) => {
      const next = new Map(previous);
      if (closure) next.set(sessionId, closure);
      else next.delete(sessionId);
      return next;
    });
  };

  const renderCloseButton = (
    session: ComputerSession | BrowserSession,
    name: string,
    descriptionId: string,
    source: HostSourceSummary,
  ) => {
    const desktop = "target" in session;
    const label = t(desktop ? "sessions.endSession" : "computer.dest.closeBrowser");
    const pending = closures.get(session.id);
    const close = async () => {
      const sessionId = session.id;
      const type = desktop ? "computer.session.close" : "browser.session.close";
      const commandId = pending?.commandId ?? newCommandId();
      const command = { type, commandId, sessionId } as const;
      let unresolved = Boolean(pending);
      setClosure(sessionId, { commandId, busy: true });
      try {
        if (
          !pending &&
          !(await api.overlays.confirm({
            title: t(desktop ? "computer.dest.closeDesktopTitle" : "computer.dest.closeBrowserTitle", { name }),
            body: t(
              desktop
                ? "computer.dest.closeDesktopBody"
                : session.computerSessionId
                  ? "computer.dest.closeLinkedBrowserBody"
                  : "computer.dest.closeBrowserBody",
            ),
            ok: label,
            danger: true,
          }))
        ) {
          return;
        }
        let receipt = pending ? await api.host.recoverReceipt?.(command) : null;
        if (!receipt) {
          const result = await runCommand(api.host, type, { sessionId }, commandId);
          receipt = result.receipt;
          unresolved = result.transportUnknown;
          if (unresolved) {
            receipt = await api.host.recoverReceipt?.(command).catch(() => null);
            unresolved = !receipt;
          }
          if (!receipt && result.error) api.overlays.toast(result.error, { kind: "err" });
        }
        if (receipt) {
          unresolved = false;
          if (receipt.status === "rejected") {
            api.overlays.toast(formatUserError(receipt.error ?? receipt.status, t), { kind: "err" });
          } else if (desktop ? session.ownedVirtualDisplayId != null : session.computerSessionId) {
            void probeHost(source, undefined, { fresh: true });
          }
        }
      } catch (err) {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      } finally {
        setClosure(sessionId, unresolved ? { commandId, busy: false } : null);
      }
    };
    return (
      <button
        type="button"
        className="btn sm ghost comp-deck-close"
        disabled={!source.enabled || source.connection !== "live" || pending?.busy}
        aria-describedby={descriptionId}
        aria-busy={pending?.busy || undefined}
        onClick={() => void close()}
      >
        {pending?.busy ? <span className="spin" aria-hidden="true" /> : <Icon name="x" cls="xs" />}
        <span>{pending && !pending.busy ? t("common.retry") : label}</span>
      </button>
    );
  };

  const renderCard = (entry: ComputerHostEntry) => {
    const { source, canView, canControl, sessions } = entry;
    const snap = hostSnapshots[source.key];
    const status = snap?.status ?? null;
    const targets = snap?.targets ?? [];
    const isOnline = source.enabled && source.connection === "live";
    const isBusy = openingHostKey === source.key;
    const isRecovering = recoveringHostKey === source.key;
    const isRechecking = recheckingKey === source.key;
    const hasVirtualDisplay = status?.capabilities.virtualDisplay ?? false;
    const permsMissing = status?.status === "permissions-required";
    const serviceNotInstalled = status?.status === "not-installed" || status?.status === "unsupported";
    const serviceOffline = Boolean(status && !status.ready && !permsMissing);
    const route = source.local ? null : source.path ? formatRouteLabel(t, source.path) : null;
    const rtt = isOnline ? formatRttMs(source.rttMs) : null;
    const osText = osDisplayLabel(status?.platform, status?.arch);
    const encText = encoderLabel(status?.encoders);
    const displays = targets.filter((x) => x.kind === "display" || x.kind === "virtual_display");
    const primaryDisplay = displays[0];
    const hasHandoff = sessions.some((s) => s.state === "handoff_waiting");
    const hasAgentActing = sessions.some((s) => s.state === "agent_acting");
    const lastFrame = sessions.map((s) => getSessionThumbnail(s.id)).find(Boolean) ?? null;

    return (
      <article
        key={source.key}
        className={`comp-deck-card${!isOnline ? " is-offline" : ""}${hasHandoff ? " is-handoff" : ""}${hasAgentActing ? " is-acting" : ""}`}
        data-remote={source.local ? "false" : "true"}
      >
        {/* Ambient Studio Monitor Preview Header */}
        <div className="comp-deck-preview" data-online={isOnline ? "true" : "false"}>
          {lastFrame ? (
            <>
              <img src={lastFrame} alt="" className="comp-deck-last-thumb" />
              <span className="comp-deck-badge comp-deck-last-frame">{t("computer.dest.lastFrame")}</span>
            </>
          ) : (
            <div className="comp-deck-screen">
              <div className="comp-deck-screen-bar" aria-hidden="true">
                <span />
                <span />
                <span />
              </div>
              <div className="comp-deck-screen-center">
                <Icon name={source.local ? "monitor" : "server"} cls="md" />
                {primaryDisplay ? (
                  <span className="comp-deck-res num">
                    {Math.round(primaryDisplay.bounds.width)}×{Math.round(primaryDisplay.bounds.height)}
                  </span>
                ) : null}
              </div>
            </div>
          )}

          <div className="comp-deck-preview-badges">
            <span className={`comp-deck-badge is-${isOnline ? "live" : "off"}`}>
              <span
                className={`comp-status-dot is-${hasHandoff ? "att" : hasAgentActing ? "run" : isOnline ? "accent" : "muted"}`}
              />
              <span>{source.local ? t("computer.dest.thisDevice") : t("computer.dest.remoteDevice")}</span>
            </span>
            {route ? (
              <span className="comp-deck-badge">
                <span>{route}</span>
                {rtt ? <span className="num">{rtt}</span> : null}
              </span>
            ) : encText ? (
              <span className="comp-deck-badge">
                <span>{encText}</span>
              </span>
            ) : null}
          </div>
        </div>

        {/* Device Metadata & Capabilities */}
        <div className="comp-deck-body">
          <div className="comp-deck-title-row">
            <h2 className="ell">{source.name || source.key}</h2>
            {serviceNotInstalled ? (
              <span className="tag att">{t("computer.dest.serviceNotInstalled")}</span>
            ) : serviceOffline ? (
              <span className="tag att">{t("computer.dest.serviceOffline")}</span>
            ) : permsMissing ? (
              <span className="tag att">{t("computer.dest.permsNeeded")}</span>
            ) : hasHandoff ? (
              <span className="tag att">{t("computer.dest.handoffBadge")}</span>
            ) : null}
          </div>

          <div className="comp-deck-meta">
            {osText ? <span>{osText}</span> : null}
            {encText ? <span>{encText}</span> : null}
            {displays.length > 0 ? (
              <span className="num">
                {displays.length} {t("computer.dest.displays")}
              </span>
            ) : null}
            {!isOnline ? <span>{t(`conn.${source.connection}`)}</span> : null}
          </div>

          {/* Honest Authorization / Offline / Daemon-Unavailable Guidance */}
          {!isOnline ? (
            <p className="comp-deck-note">{t("computer.dest.offlineBody")}</p>
          ) : !canView ? (
            <p className="comp-deck-note">{t("computer.dest.noPermissionView")}</p>
          ) : serviceNotInstalled ? (
            <p className="comp-deck-note">{t("computer.dest.serviceNotInstalledBody")}</p>
          ) : serviceOffline ? (
            <p className="comp-deck-note">{t("computer.dest.serviceOfflineBody")}</p>
          ) : !canControl ? (
            <p className="comp-deck-note">{t("computer.dest.viewOnlyHint")}</p>
          ) : null}

          {sessions.length > 0 ? (
            <>
              <ul className="comp-deck-sessions" aria-label={t("computer.dest.liveSessions")}>
                {sessions.map((sess) => {
                  const name = computerSessionTitle(sess, t("tab.computer"));
                  const descriptionId = `${sessionLabelId}-${sess.id}`;
                  const linkedBrowser = browserSessions.find((browser) => browser.computerSessionId === sess.id);
                  const canClose = linkedBrowser
                    ? !source.capabilities || source.capabilities.includes("operate")
                    : canControl;
                  return (
                    <li key={sess.id} className="comp-deck-sess-item">
                      <button type="button" className="comp-deck-sess-chip" onClick={() => enterSession(sess.id)}>
                        <span
                          aria-hidden="true"
                          className={`comp-status-dot is-${
                            sess.state === "handoff_waiting"
                              ? "att"
                              : sess.state === "agent_acting"
                                ? "run"
                                : sess.state === "human_control"
                                  ? "accent"
                                  : "muted"
                          }`}
                        />
                        <span className="comp-deck-sess-copy">
                          <span className="ell" id={descriptionId} title={name}>
                            {name}
                          </span>
                          <span className="comp-deck-sess-state">{t(`computer.state.${sess.state}`)}</span>
                        </span>
                      </button>
                      {canClose
                        ? renderCloseButton(
                            linkedBrowser ?? sess,
                            linkedBrowser ? browserTitle(linkedBrowser) : name,
                            descriptionId,
                            source,
                          )
                        : null}
                    </li>
                  );
                })}
              </ul>
              <p className="comp-deck-note">{t("computer.dest.sessionsStayOpen")}</p>
            </>
          ) : null}

          {/* Card Actions */}
          <div className="comp-deck-actions">
            {!isOnline ? (
              <button
                type="button"
                className="btn sm"
                disabled={isRechecking}
                onClick={() => void handleRecheck(source.key)}
              >
                {isRechecking ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                <span>{t("computer.dest.recheckConn")}</span>
              </button>
            ) : !canView ? null : permsMissing ? (
              <button
                type="button"
                className="btn sm primary"
                onClick={() =>
                  openComputerWizard(api, {
                    initialStep: "perms",
                    hostKey: source.key,
                    workspaceId: null,
                    onOpened: (sess) => enterSession(sess.id),
                  })
                }
              >
                <Icon name="shield" cls="xs" />
                <span>{t("computer.dest.grantPerms")}</span>
              </button>
            ) : serviceNotInstalled ? (
              <button
                type="button"
                className="btn sm"
                disabled={snap?.loading}
                onClick={() => void probeHost(source, undefined, { fresh: true })}
              >
                {snap?.loading ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                <span>{t("computer.dest.recheckService")}</span>
              </button>
            ) : serviceOffline ? (
              <>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={isRecovering}
                  aria-busy={isRecovering || undefined}
                  onClick={() => void recoverHostService(source)}
                >
                  {isRecovering ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                  <span>{t(isRecovering ? "computer.dest.startingService" : "computer.dest.startService")}</span>
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={isRecovering || snap?.loading}
                  onClick={() => void probeHost(source, undefined, { fresh: true })}
                >
                  <span>{t("computer.dest.recheckService")}</span>
                </button>
              </>
            ) : canControl ? (
              <>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={isBusy}
                  aria-busy={isBusy || undefined}
                  onClick={() => void enterHostDesktop(entry, "smart")}
                >
                  {isBusy ? <span className="spin" /> : <Icon name="monitor" cls="xs" />}
                  <span>
                    {sessions.length > 0 ? t("computer.dest.resumeDesktop") : t("computer.dest.enterDesktop")}
                  </span>
                </button>
                {hasVirtualDisplay ? (
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={isBusy}
                    onClick={() => void enterHostDesktop(entry, "physical_display")}
                  >
                    <span>{t("computer.dest.physicalDisplay")}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={isBusy}
                  onClick={() => void enterHostDesktop(entry, "window_picker")}
                >
                  <span>{t("computer.dest.pickWindow")}</span>
                </button>
              </>
            ) : sessions.length > 0 ? (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => {
                  const first = sessions[0];
                  if (first) enterSession(first.id);
                }}
              >
                <Icon name="monitor" cls="xs" />
                <span>{t("computer.dest.watchDesktop")}</span>
              </button>
            ) : (
              <span className="comp-deck-muted">{t("computer.dest.noActiveToWatch")}</span>
            )}
          </div>
        </div>
      </article>
    );
  };

  const deckInner = (
    <div className="comp-deck-inner">
      <header className="comp-deck-hero">
        <div className="comp-deck-hero-copy">
          <h1>{t("computer.dest.title")}</h1>
          <p>{t("computer.dest.subtitle")}</p>
        </div>
        <div className="comp-deck-hero-acts">
          <button
            type="button"
            className="ibtn comp-deck-refresh"
            onClick={() => void refreshAll()}
            aria-label={t("computer.wizard.refreshTargets")}
          >
            <Icon name="reload" cls="sm" />
          </button>
          <button type="button" className="btn sm primary" onClick={() => openPairRemoteHostDialog(api)}>
            <Icon name="plus" cls="xs" />
            <span>{t("computer.dest.pairDevice")}</span>
          </button>
        </div>
      </header>

      {/* Unified Urgent Handoff Alert Strip across Computer & Browser Sessions */}
      {handoffSessions.length > 0 || handoffBrowsers.length > 0 ? (
        <section className="comp-deck-handoffs" aria-label={t("computer.card.handoffNeeded")}>
          {handoffSessions.map((sess) => (
            <div key={sess.id} className="comp-deck-handoff-row">
              <Icon name="hand" cls="sm" />
              <div className="comp-deck-handoff-copy">
                <strong>{sess.target.label}</strong>
                <span>{sess.handoff?.reason ?? t("computer.card.handoffNeeded")}</span>
              </div>
              <button type="button" className="btn sm primary" onClick={() => enterSession(sess.id)}>
                {t("computer.card.takeOverResolve")}
              </button>
            </div>
          ))}
          {handoffBrowsers.map((bs) => (
            <div key={bs.id} className="comp-deck-handoff-row">
              <Icon name="globe" cls="sm" />
              <div className="comp-deck-handoff-copy">
                <strong>{bs.customTitle || bs.title || (bs.url ? displayHost(bs.url) : bs.id)}</strong>
                <span>{bs.handoff?.reason ?? t("sessions.state.handoff")}</span>
              </div>
              <button type="button" className="btn sm primary" onClick={() => openBrowserSession(bs)}>
                {t("computer.card.takeOverResolve")}
              </button>
            </div>
          ))}
        </section>
      ) : null}

      {hosts.length === 0 ? (
        <div className="comp-deck-empty">
          <EmptyState
            surface="stage"
            scene="stage"
            title={t("computer.dest.emptyDevicesTitle")}
            body={t("computer.dest.emptyDevicesBody")}
            actions={
              <button type="button" className="btn sm primary" onClick={() => openPairRemoteHostDialog(api)}>
                <Icon name="plus" cls="xs" />
                <span>{t("computer.dest.pairDevice")}</span>
              </button>
            }
          />
        </div>
      ) : (
        <>
          <div className="comp-deck-summary">
            <span className="num">
              {liveCount}/{hosts.length} {t("computer.dest.devices")}
            </span>
            {activeSessions.length > 0 ? (
              <span className="num">
                · {activeSessions.length} {t("computer.dest.liveSessions")}
              </span>
            ) : null}
            {activeBrowsers.length > 0 ? (
              <span className="num">
                · {activeBrowsers.length} {t("computer.dest.liveBrowsers")}
              </span>
            ) : null}
          </div>
          <div className="comp-deck-grid">{hosts.map(renderCard)}</div>

          {activeBrowsers.length > 0 ? (
            <section className="comp-deck-browsers" aria-label={t("computer.dest.liveBrowsers")}>
              <div className="comp-deck-section-head">
                <Icon name="globe" cls="sm" />
                <h2>{t("computer.dest.liveBrowsers")}</h2>
                <span className="comp-deck-count num">{activeBrowsers.length}</span>
              </div>
              <div className="comp-deck-browser-grid">
                {activeBrowsers.map((bs) => {
                  const name = browserTitle(bs);
                  const descriptionId = `${sessionLabelId}-${bs.id}`;
                  const source = browserSource(bs);
                  const canClose = source && (!source.capabilities || source.capabilities.includes("operate"));
                  const errCount = (bs.consoleErrorCount ?? 0) + (bs.networkErrorCount ?? 0);
                  const backendText =
                    bs.backend === "virtual_display_cdp"
                      ? t("browser.backend.virtualDisplay")
                      : bs.backend === "headless_cdp"
                        ? t("browser.backend.headless")
                        : t("browser.backend.desktop");
                  const isEsc = escalatingBrowserId === bs.id;
                  return (
                    <article
                      key={bs.id}
                      className={`comp-deck-browser-card${bs.state === "handoff_waiting" ? " is-handoff" : ""}`}
                    >
                      <div className="comp-deck-browser-head">
                        <span className="comp-deck-browser-ic" aria-hidden="true">
                          <Icon name="globe" cls="sm" />
                        </span>
                        <div className="comp-deck-browser-copy">
                          <strong className="ell" id={descriptionId} title={name}>
                            {name}
                          </strong>
                          <span className="ell mono">{bs.url || "about:blank"}</span>
                        </div>
                        <span className="comp-deck-badge">{backendText}</span>
                        {errCount > 0 ? <span className="tag att num">{errCount} err</span> : null}
                      </div>
                      <div className="comp-deck-browser-acts">
                        <button type="button" className="btn xs primary" onClick={() => openBrowserSession(bs)}>
                          <Icon name="globe" cls="xs" />
                          <span>{t("computer.dest.openBrowser")}</span>
                        </button>
                        {canClose ? renderCloseButton(bs, name, descriptionId, source) : null}
                        {bs.computerSessionId ? (
                          <button
                            type="button"
                            className="btn xs ghost"
                            onClick={() => {
                              if (bs.computerSessionId) enterSession(bs.computerSessionId);
                            }}
                          >
                            <Icon name="monitor" cls="xs" />
                            <span>{t("browser.remote.openDesktop")}</span>
                          </button>
                        ) : api.host.client.browser?.escalate && bs.backend !== "virtual_display_cdp" ? (
                          <button
                            type="button"
                            className="btn xs ghost"
                            disabled={isEsc}
                            onClick={() => void escalateBrowser(bs)}
                          >
                            {isEsc ? <span className="spin" /> : <Icon name="deck" cls="xs" />}
                            <span>{t("browser.remote.escalate")}</span>
                          </button>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ) : null}
        </>
      )}
    </div>
  );

  if (tier === "mobile") {
    return (
      <PullToRefresh
        className="comp-deck-page"
        onRefresh={async () => {
          await refreshAll();
        }}
        onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
      >
        {deckInner}
      </PullToRefresh>
    );
  }

  return <div className="comp-deck-page">{deckInner}</div>;
}
