import type { HostClient, HostSourceSummary } from "@ramulus/client";
import type { MagpieObservation } from "@ramulus/core";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEnsureDeferredSnapshot, useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { openExternalUrl } from "../../platform-io.ts";
import { canManageAgentAuth } from "../../settings/agents/use-agent-software.ts";
import { useWebStepUpStatus } from "../../settings/agents/use-step-up.ts";
import { HostPicker, hostSourceLabel } from "../../settings/controls.tsx";
import { StepUpInlinePanel } from "../../settings/host/StepUpInlinePanel.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { useFormTier, useShell, useTabHidden } from "../../shell/context.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import { useUi } from "../../state/ui-store.ts";
import { BackgroundGuide } from "./MagpieBackground.tsx";
import { MagpieFrame } from "./MagpieFrame.tsx";
import { MagpieSyncButton } from "./MagpieSync.tsx";
import { magpieObservationPolicy, magpieScope, readMagpieOverview, remoteGateways } from "./magpie-bridge.ts";
import "../../styles/settings-pages.css";
import "./magpie.css";

function useMagpieTarget() {
  const { host: store } = useShell();
  const sources = useHostTree((s) => s.hostSources);
  const selected = useUi((s) => s.magpieHostKey);
  const source =
    selected === null
      ? (sources?.find((item) => item.local) ?? sources?.[0])
      : sources?.find((item) => item.key === selected);
  const hostKey = selected ?? source?.key ?? "local";
  const client = store.directory ? source && store.directory.clientForHost?.(hostKey) : store.client;
  const live = useHostTree((s) => s.connection);
  const connection = source ? source.enabled && source.connection : store.directory ? null : live;
  const host = useHostTree((s) => s.host);
  const scope = source ? magpieScope(source) : JSON.stringify([hostKey, host?.id, host?.dataEpoch]);
  return { sources, source, scope, hostKey, connection, client: connection === "live" ? client : undefined };
}

export function MagpiePage() {
  const api = useShell();
  const t = useT();
  const { client, source, scope, hostKey, connection } = useMagpieTarget();
  const directory = api.host.directory;
  const hidden = useTabHidden();
  const phone = useFormTier() === "mobile";
  const hub = useUi((s) => phone && s.mobileView === "hub");
  const [retrying, setRetrying] = useState(false);
  if (hidden || hub) return null;
  const connecting = connection === "connecting" || connection === "reconnecting";
  const retry = async () => {
    setRetrying(true);
    try {
      if (directory) await directory.recheck(hostKey, { reason: "manual" });
      else await api.host.recheck?.({ waitForAttempt: true });
    } catch {
      api.overlays.toast(t("magpie.error"), { kind: "err" });
    } finally {
      setRetrying(false);
    }
  };
  return (
    <div className="magpie-page">
      {client ? (
        <HostMagpie key={scope} source={source} client={client} scope={scope} hostKey={hostKey} />
      ) : (
        <div className="magpie-wait" role="status">
          <Icon name="magpie" cls="magpie-mark" />
          <h2>{t(connecting ? `conn.${connection}` : "host.disconnected")}</h2>
          {connection === "connecting" ? (
            <span className="spin" />
          ) : (
            <div className="magpie-actions">
              {(directory ? source?.enabled : api.host.recheck) && (
                <button type="button" className="btn" disabled={retrying} onClick={() => void retry()}>
                  {retrying && <span className="spin" />}
                  {t("common.retry")}
                </button>
              )}
              <button type="button" className="btn ghost" onClick={() => api.openSettings("host", source?.key ?? null)}>
                {t("host.openSettings")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function MagpieTopActions() {
  const api = useShell();
  const { sources, hostKey, client, scope, source } = useMagpieTarget();
  const t = useT();
  const phone = useFormTier() === "mobile";
  const showDesktop = useUi((s) => s.magpieDesktopScope === scope);
  const ready = useUi((s) => s.magpieSync?.scope === scope);
  const single = source && sources?.length === 1;
  const label =
    single && (phone || !source.local)
      ? hostSourceLabel(source, t("host.localService"))
      : phone && !sources?.length
        ? t(api.host.directory ? "host.connections" : "host.localService")
        : null;
  return (
    <div className="magpie-tools">
      {label && <span className="magpie-host">{label}</span>}
      <HostPicker
        sources={sources}
        value={hostKey}
        onChange={(key) => api.ui.getState().set(() => ({ magpieHostKey: key }))}
      />
      <div className="magpie-top-actions">
        {ready && <MagpieSyncButton scope={scope} />}
        {showDesktop && client && <DesktopButton key={`desktop:${scope}`} variant="toolbar" />}
        {client && (!source?.capabilities || source.capabilities.includes("admin")) && (
          <ConnectionsButton key={scope} />
        )}
        {ready && <MagpieMore key={`more:${scope}`} />}
      </div>
    </div>
  );
}

function MagpieMore() {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const hideKeys = env.formFactor === "phone" && env.input.keyboardMode === "virtual";
  const dismiss = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => dismiss.current?.(), []);
  const appearance = () => api.openSettings("appearance");
  if (hideKeys) {
    return (
      <button
        type="button"
        className="ibtn"
        aria-label={t("set.appearance")}
        data-tip={t("magpie.appearanceManaged")}
        onClick={appearance}
      >
        <Icon name="palette" cls="sm" />
      </button>
    );
  }
  return (
    <button
      type="button"
      className="ibtn magpie-more"
      aria-haspopup="menu"
      aria-label={t("common.more")}
      data-tip={t("common.more")}
      onClick={(event) => {
        dismiss.current = api.overlays.menu(
          event.currentTarget,
          [
            { icon: "palette", label: t("magpie.followsAppearance"), run: appearance },
            { icon: "keyboard", label: t("set.keys"), run: () => api.openSettings("keys", "keys.go-magpie") },
          ],
          { align: "end", toggle: true },
        );
      }}
    >
      <Icon name="more" cls="sm" />
    </button>
  );
}

function isCurrentTarget(api: ShellApi, client: HostClient, source: HostSourceSummary | undefined, hostKey: string) {
  const state = api.host.getState();
  if ((api.ui.getState().magpieHostKey ?? hostKey) !== hostKey) return false;
  if (!api.host.directory) return state.connection === "live" && api.host.client === client;
  const target = state.hostSources?.find((item) => item.key === hostKey);
  return (
    !!target?.enabled &&
    target.connection === "live" &&
    target.reference === source?.reference &&
    api.host.directory.clientForHost?.(hostKey) === client
  );
}

function DesktopButton({ variant }: { variant: "toolbar" | "secondary" | "primary" }) {
  const api = useShell();
  const t = useT();
  const phone = useFormTier() === "mobile";
  const { client, source, hostKey, scope } = useMagpieTarget();
  const opening = useUi((s) => s.magpieOpeningScope === scope);
  if (!client?.magpie?.handoff || (source && !source.local)) return null;
  const toolbar = variant === "toolbar";
  const open = async () => {
    if (!client.magpie?.handoff || !isCurrentTarget(api, client, source, hostKey)) return;
    const state = api.ui.getState();
    if (state.magpieOpeningScope === scope || (toolbar && state.magpieDesktopScope !== scope)) return;
    api.ui.setState({ magpieOpeningScope: scope });
    try {
      const result = await client.magpie.handoff("magpie");
      if (result.state === "requested") {
        api.overlays.toast(t("magpie.requested"), { kind: "info" });
      } else {
        api.overlays.toast(t(result.state === "unavailable" ? "magpie.manual" : "magpie.openFailed"), { kind: "err" });
      }
    } catch {
      api.overlays.toast(t("magpie.openFailed"), { kind: "err" });
    } finally {
      if (api.ui.getState().magpieOpeningScope === scope) api.ui.setState({ magpieOpeningScope: null });
    }
  };

  return (
    <button
      type="button"
      className={toolbar ? "btn ghost magpie-top-desktop" : variant === "primary" ? "btn primary" : "btn"}
      aria-label={t("magpie.open")}
      data-tip={toolbar ? t("magpie.open") : undefined}
      aria-busy={opening}
      disabled={opening}
      onClick={() => void open()}
    >
      {opening ? <span className="spin" /> : <Icon name="externalLink" cls="sm" />}
      <span className={toolbar ? "magpie-desktop-label" : undefined}>
        {t(toolbar && phone ? "magpie.openShort" : "magpie.open")}
      </span>
    </button>
  );
}

function ConnectionsButton({ fallback = false }: { fallback?: boolean }) {
  const { overlays } = useShell();
  const t = useT();
  const dismiss = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => dismiss.current?.(), []);
  return (
    <button
      type="button"
      className={fallback ? "btn" : "btn ghost magpie-top-connections"}
      aria-haspopup="dialog"
      aria-label={t("magpie.connections")}
      data-tip={fallback ? undefined : t("magpie.connections")}
      onClick={(event) => {
        dismiss.current = overlays.popover(event.currentTarget, (close) => <Connections close={close} />, {
          align: "end",
          role: "dialog",
          cls: "magpie-pop",
          toggle: true,
        });
      }}
    >
      <Icon name="link" cls="sm" />
      <span className={fallback ? undefined : "magpie-top-label"}>{t("magpie.connections")}</span>
    </button>
  );
}

function Connections({ close }: { close: () => void }) {
  const t = useT();
  const { client, source, scope, hostKey } = useMagpieTarget();
  return (
    <div className="magpie-connections">
      <header className="magpie-row">
        <h2>{t("magpie.connections")}</h2>
        <span className="magpie-host">{hostSourceLabel(source, t("host.localService"))}</span>
        <button type="button" className="ibtn" aria-label={t("common.close")} onClick={close}>
          <Icon name="x" cls="sm" />
        </button>
      </header>
      {client && (
        <HostMagpie key={scope} source={source} client={client} scope={scope} hostKey={hostKey} close={close} />
      )}
    </div>
  );
}

function GatewayState({ data }: { data: MagpieObservation }) {
  const t = useT();
  return (
    <span className="magpie-status" data-state={data.state}>
      {t(`magpie.status.${data.state}`)}
    </span>
  );
}

function HostMagpie({
  source,
  client,
  scope,
  hostKey,
  close,
}: {
  source: HostSourceSummary | undefined;
  client: HostClient;
  scope: string;
  hostKey: string;
  close?: () => void;
}) {
  const api = useShell();
  const t = useT();
  const local = !source || source.local;
  const web = useWebStepUpStatus(client, api.platform.kind, local && !source?.capabilities);
  const canManage = canManageAgentAuth(
    api.platform.kind,
    local ? "local" : "remote",
    client.baseUrl,
    source,
    web.elevated,
  );
  const [started, setStarted] = useState(false);
  const resourceKey = `magpie:${scope}`;
  const [cached] = useState(() => api.host.resources?.peek<MagpieObservation>(resourceKey)?.data);
  const { data, loading, refreshing, error, refresh } = useHostResource(
    api.host,
    canManage ? resourceKey : null,
    (signal) => readMagpieOverview(client, signal),
    magpieObservationPolicy,
  );
  const panel = !!close;
  const missing = data?.state === "missing";
  const bridge = data?.canEmbed && !missing && client.magpie?.web && client.magpie.request ? client.magpie : null;
  // A model gateway that requires a key still has its own native Web login.
  const running = data?.state === "healthy" || data?.state === "unauthorized";
  const syncStopped =
    data?.state === "stopped" &&
    data.sync.automatic !== false &&
    data.sync.state !== "off" &&
    data.sync.state !== "unknown";
  const embedded = bridge && (started || running);
  const showDetails = canManage && (panel || !embedded);
  useEnsureDeferredSnapshot(showDetails);
  const credentials = useHostTree((s) =>
    showDetails ? (api.host.directory ? api.host.directory.hostState?.(hostKey) : s)?.vaultCredentials : undefined,
  );

  // Connections refreshes the shared observation without replacing the page.
  // A cached "running" observation cannot authorize a new Web process. The
  // user may have stopped Magpie while another Host or destination was active.
  // A cached stopped result also needs a fresh check after a manual start.
  // Compare the observation itself. refresh() can settle before the updated
  // cache reaches the subscriber, including on cancellation.
  const awaitingObservation = !panel && !started && !!bridge && data === cached;
  const canOpen = !!(canManage && local && !missing && data?.canOpen && client.magpie?.handoff && !error);
  // The top bar and Stage are siblings. Publish only the eligible scope, never
  // another status request, a client reference or a persisted launch intent.
  const desktopScope = !panel && canOpen && bridge && !awaitingObservation ? scope : null;
  const { ui } = api;
  useLayoutEffect(() => {
    if (!desktopScope) return;
    ui.setState({ magpieDesktopScope: desktopScope });
    return () => {
      if (ui.getState().magpieDesktopScope === desktopScope) ui.setState({ magpieDesktopScope: null });
    };
  }, [ui, desktopScope]);

  const checked = useRef(false);
  useEffect(() => {
    if (!canManage || checked.current) return;
    checked.current = true;
    if (data && (panel || awaitingObservation)) void refresh();
  }, [panel, canManage, awaitingObservation, data, refresh]);

  // Observe a later app/CLI launch on the selected Host, including paired clients.
  // Never start a stopped or unconfirmed gateway by opening its Web service.
  const attempts = useRef(0);
  useEffect(() => {
    if (panel || !data || running || embedded || refreshing || error) return;
    const probe = () => {
      if (document.visibilityState !== "hidden") void refresh();
    };
    const resume = () => {
      attempts.current = 0;
      probe();
    };
    const delay = Math.min(30_000, 4_000 * 2 ** Math.min(3, Math.floor(attempts.current / 3)));
    const timer = window.setTimeout(() => {
      attempts.current++;
      probe();
    }, delay);
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [panel, data, running, embedded, error, refreshing, refresh]);

  if (!canManage) {
    if (web.loading)
      return (
        <div className="magpie-wait" role="status">
          <Icon name="magpie" cls="magpie-mark" />
          {t("magpie.loading")}
        </div>
      );
    return (
      <div className="magpie-wait">
        <Icon name="magpie" cls="magpie-mark" />
        {local && web.status && client.startStepUp && client.verifyStepUp ? (
          <StepUpInlinePanel client={client} />
        ) : (
          <p role="status">{t("magpie.admin")}</p>
        )}
      </div>
    );
  }
  if (!panel && embedded && data && !error && !awaitingObservation) {
    return (
      <MagpieFrame
        bridge={bridge}
        scope={scope}
        target={source}
        data={data}
        refresh={refresh}
        fallback={<ConnectionsButton fallback />}
      />
    );
  }
  if (!error && ((loading && !data) || awaitingObservation))
    return (
      <div className="magpie-wait" role="status">
        <Icon name="magpie" cls="magpie-mark" />
        <span className="spin" />
        {t("magpie.loading")}
      </div>
    );

  const current = () => isCurrentTarget(api, client, source, hostKey);
  const fail = () => api.overlays.toast(t("magpie.error"), { kind: "err" });
  const addRemote = async () => {
    close?.();
    const { openAddCredentialDialog } = await import("../../settings/accounts/AccountsPage.tsx");
    if (
      !current() ||
      !openAddCredentialDialog(api, {
        client,
        isRemote: !local,
        target: { label: hostSourceLabel(source, t("host.localService")), available: current },
        initial: { remoteMagpie: true, provider: "magpie", kind: "custom_gateway", label: t("magpie.remote") },
      })
    )
      fail();
  };
  const gateways = remoteGateways(credentials ?? []);
  const addGateway = client.vault && (
    <button type="button" className="btn" onClick={() => void addRemote().catch(fail)}>
      <Icon name={panel || gateways.length ? "plus" : "link"} cls="sm" />
      {t("magpie.addRemote")}
    </button>
  );
  const recheck = (
    <button
      type="button"
      className={error && !panel ? "btn primary" : "btn ghost"}
      aria-busy={refreshing}
      disabled={loading || refreshing}
      onClick={() => void refresh()}
    >
      <Icon name="reload" cls="xs" />
      {t("magpie.recheck")}
    </button>
  );
  const launch = canOpen && <DesktopButton variant={panel || bridge ? "secondary" : "primary"} />;
  const direct = (
    <DirectConnections
      gateways={gateways}
      add={addGateway}
      manage={() => {
        close?.();
        if (current()) api.openSettings("providers", `host:${hostKey}`);
        else fail();
      }}
    />
  );
  if (panel) {
    return (
      <>
        <section>
          <div className="magpie-row">
            <h3>
              <Icon name="server" cls="sm" />
              {t("magpie.local")}
            </h3>
            {data &&
              !error &&
              (refreshing && data.state === "stopped" ? (
                <span className="magpie-status" role="status">
                  {t("magpie.loading")}
                </span>
              ) : (
                <GatewayState data={data} />
              ))}
          </div>
          {error ? (
            <p role="alert">{t("magpie.error")}</p>
          ) : (
            <p className="mono">{[data?.endpoint, data?.version && `v${data.version}`].filter(Boolean).join(" · ")}</p>
          )}
          <div className="magpie-actions">
            {launch}
            {recheck}
          </div>
        </section>
        {data && !missing && !error && (
          <NativeGuides data={data} scope={scope} close={close} syncStopped={syncStopped} />
        )}
        {direct}
      </>
    );
  }
  return (
    <div className="magpie-setup">
      <div className="magpie-intro">
        <div className="magpie-art" aria-hidden="true">
          <span>
            <Icon name="magpie" cls="magpie-mark" />
          </span>
        </div>
        <h1>{t("rail.magpie")}</h1>
        {error ? (
          <p role="alert">{t("magpie.error")}</p>
        ) : (
          <p>
            {t(
              syncStopped
                ? "magpie.syncBackground"
                : missing
                  ? "magpie.missing"
                  : bridge
                    ? "magpie.webHint"
                    : data?.state === "stopped"
                      ? "magpie.stopped"
                      : "magpie.manual",
            )}
          </p>
        )}
        <div className="magpie-actions">
          {!error && missing && (
            <button
              type="button"
              className="btn primary"
              onClick={() => openExternalUrl("https://usemagpie.ai/#get", api.platform)}
            >
              {t("magpie.installGuide")}
              <Icon name="externalLink" cls="xs" />
            </button>
          )}
          {!error && bridge && (
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                if (current()) setStarted(true);
              }}
            >
              {t("magpie.startWeb")}
            </button>
          )}
          {launch}
          {error && recheck}
          {!gateways.length && addGateway}
        </div>
        {data && !error && (
          <div className="magpie-details">
            <span role="status">
              <GatewayState data={data} />
            </span>
            {recheck}
          </div>
        )}
      </div>
      {gateways.length > 0 && direct}
    </div>
  );
}

function NativeGuides({
  data,
  scope,
  close,
  syncStopped,
}: {
  data: MagpieObservation;
  scope: string;
  close: () => void;
  syncStopped: boolean;
}) {
  const api = useShell();
  const { sync } = data;
  const hasSyncAction = useUi((s) => s.magpieSync?.scope === scope);
  // A successful last sync can outlive the gateway. Retain failures and
  // replacement notices even when automatic sync is paused.
  const paused = syncStopped && !hasSyncAction && sync.state === "synced";
  const configured = sync.state !== "off" && sync.state !== "unknown";
  const t = useT();
  const locale = useLocale();
  const guideLocale = locale.startsWith("zh") ? "zh/" : locale === "ja" ? "ja/" : "";
  return (
    <>
      {(["sync", "remote"] as const).map((topic) => (
        <section key={topic}>
          <div className="magpie-row">
            <h3>
              <Icon name={topic === "sync" ? "reload" : "link"} cls="sm" />
              {t(`magpie.${topic}`)}
            </h3>
            <button
              type="button"
              className="btn ghost xs"
              onClick={() => openExternalUrl(`https://usemagpie.ai/docs/${guideLocale}${topic}`, api.platform)}
            >
              {t("magpie.help")}
              <Icon name="externalLink" cls="xs" />
            </button>
          </div>
          {topic === "sync" && (
            <div className="magpie-row">
              <span className="magpie-status" data-state={paused ? "stopped" : sync.state}>
                {sync.provider && `${sync.provider} · `}
                {t(
                  paused
                    ? "state.paused"
                    : sync.state === "unknown"
                      ? "magpie.status.unknown"
                      : `magpie.syncStatus.${sync.state}`,
                )}
              </span>
              <MagpieSyncButton scope={scope} close={close} />
            </div>
          )}
          {topic === "sync" && configured && sync.automatic === false ? (
            <p>{t("magpie.syncManualOnly")}</p>
          ) : topic === "sync" && configured && data.background ? (
            <BackgroundGuide background={data.background} scope={scope} />
          ) : (
            (topic !== "sync" || configured || !hasSyncAction) && (
              <p>{t(topic === "sync" && configured ? "magpie.syncBackground" : `magpie.${topic}Guide`)}</p>
            )
          )}
        </section>
      ))}
    </>
  );
}

function DirectConnections({
  gateways,
  add,
  manage,
}: {
  gateways: ReturnType<typeof remoteGateways>;
  add: ReactNode;
  manage: () => void;
}) {
  const t = useT();
  return (
    <section className="magpie-direct">
      <div className="magpie-row">
        <h3>
          <Icon name="link" cls="sm" />
          {t("magpie.direct")}
        </h3>
        <button type="button" className="btn ghost xs" onClick={manage}>
          {t("magpie.manage")}
          <Icon name="chev" cls="xs" />
        </button>
      </div>
      {!gateways.length && <p>{t("magpie.directHint")}</p>}
      {gateways.map(({ id, label, origin, verifyStatus }) => (
        <div className="magpie-row magpie-credential" key={id}>
          <div>
            <strong>{label}</strong>
            <p className="mono">{origin}</p>
          </div>
          <span className="magpie-status" data-state={verifyStatus}>
            {t(
              verifyStatus === "ok"
                ? "accounts.vaultVerified"
                : verifyStatus === "invalid"
                  ? "accounts.vaultInvalid"
                  : "accounts.vaultUnverified",
            )}
          </span>
        </div>
      ))}
      {add}
    </section>
  );
}
