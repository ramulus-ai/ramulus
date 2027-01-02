import { cloudLoginKey, type HostClient, type HostSourceSummary } from "@ramulus/client";
import type { CloudHostDirectoryEntry, MagpieObservation } from "@ramulus/core";
import { useState } from "react";
import { flushSync } from "react-dom";
import { hasCloudRoute, pairCloudHostWithReview, recheckCloudHost } from "../../host/cloud-host-setup.ts";
import { useCloudHostName } from "../../host/display-names.ts";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { isCurrentCloudLogin } from "../../model/cloud-scope.ts";
import {
  type CloudAccountSnapshot,
  freshDirectorySession,
  getCloudAccountSnapshot,
  useCloudAccountState,
} from "../../model/use-cloud-account.ts";
import { useHostResource } from "../../model/use-host-resource.ts";
import { hostSourceLabel } from "../../settings/controls.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { useShell } from "../../shell/context.ts";
import { getDefaultDeviceName, useDeviceEnvironment } from "../../shell/environment.ts";
import { useUi } from "../../state/ui-store.ts";
import { WizardFooter, WizardHead, WizardOptionCard, WizardOptionGroup, WizardStep } from "../../ui/Wizard.tsx";
import { magpieObservationPolicy, magpieScope, readMagpieOverview } from "./magpie-bridge.ts";

type Bridge = NonNullable<HostClient["magpie"]>;

export function MagpieSyncButton({ scope, close }: { scope: string; close?: () => void }) {
  const t = useT();
  const action = useUi((s) => s.magpieSync);
  if (action?.scope !== scope) return null;
  const label = t(action.setup ? "magpie.setupSync" : close ? "magpie.manageSync" : "magpie.sync");
  return (
    <button
      type="button"
      className={close ? "btn xs" : "btn ghost magpie-top-sync"}
      aria-label={label}
      data-tip={close ? undefined : label}
      onClick={() => {
        close?.();
        action.open();
      }}
    >
      <Icon name="reload" cls={close ? "xs" : "sm"} />
      <span>{label}</span>
      {!close && <span className="magpie-sync-short">{t("magpie.syncShort")}</span>}
    </button>
  );
}

function eligible(source: HostSourceSummary) {
  const grant = source.authorization;
  return (
    source.enabled &&
    source.connection === "live" &&
    (source.capabilities ? source.capabilities.includes("admin") : source.local) &&
    (grant ? grant.scope === "full" && grant.expiresAt > Date.now() : source.local)
  );
}

function candidates(sources: readonly HostSourceSummary[] | undefined, target: HostSourceSummary) {
  return (
    sources?.filter((s) => s.key !== target.key && (!target.host || s.host?.id !== target.host.id) && eligible(s)) ?? []
  );
}

// The directory is a list of potential connections, never proof of Magpie access.
// Do not offer an existing (including disabled or restricted) binding for re-pairing.
function accountHosts(account: CloudAccountSnapshot) {
  return account.session && account.hostsAccountId === account.session.user.id ? account.hosts : [];
}

function unpaired(entries: readonly CloudHostDirectoryEntry[], sources: readonly HostSourceSummary[] | undefined) {
  const known = new Set(sources?.map((s) => s.host?.id ?? s.key));
  return entries.filter((entry) => !known.has(entry.hostId));
}

function accountChoice(account: CloudAccountSnapshot, entry: CloudHostDirectoryEntry) {
  return JSON.stringify([
    cloudLoginKey(account.session),
    entry.hostId,
    entry.hostPublicKey,
    entry.dataEpoch,
    entry.boundAt,
  ]);
}

// Only the explicit selection may ask the source installation for its native,
// passphrase-sealed "Copy setup" text. Do not cache the envelope or log errors.
async function readSetup(source: Bridge, signal: AbortSignal, current: () => boolean) {
  if (!source.web || !source.request) return;
  const { id } = await source.web(signal);
  if (!current()) return;
  const result = await source.request({ id, path: "api/davsync/setup-text", method: "POST", body: "{}" }, signal);
  if (!current() || result.status !== 200 || result.base64.length > 128 * 1024) return;
  const text: unknown = JSON.parse(atob(result.base64))?.text;
  return typeof text === "string" && /^magpie-sync:[A-Za-z0-9_-]+$/.test(text) ? text : undefined;
}

function canCopySetup(data: MagpieObservation) {
  return data.canEmbed && (data.state === "healthy" || data.state === "unauthorized") && data.sync.state === "synced";
}

// Consult the same safe observations as Connections, only while choosing
// a source. The selection is checked again before opening its Web service.
function useSyncSource(source: HostSourceSummary | undefined) {
  const { host } = useShell();
  const t = useT();
  const client = source && host.directory?.clientForHost?.(source.key);
  const { data, error, loading, refreshing, refresh } = useHostResource(
    host,
    source && client?.magpie ? `magpie:${magpieScope(source)}` : null,
    (signal) => (client ? readMagpieOverview(client, signal) : Promise.reject()),
    magpieObservationPolicy,
  );
  const label = () => {
    if (loading) return t("magpie.loading");
    if (!data || error) return t("magpie.status.unknown");
    if (data.state !== "healthy" && data.state !== "unauthorized") return t(`magpie.status.${data.state}`);
    if (!data.canEmbed) return t("magpie.status.unknown");
    const { state, provider } = data.sync;
    return [provider, t(state === "unknown" ? "magpie.status.unknown" : `magpie.syncStatus.${state}`)]
      .filter(Boolean)
      .join(" · ");
  };
  return { label: label(), checking: loading || refreshing, ready: !!data && !error && canCopySetup(data), refresh };
}

function SourceStatus({ source }: { source: HostSourceSummary }) {
  return useSyncSource(source).label;
}

interface JoinProps {
  target: HostSourceSummary;
  bridge: Bridge;
  signal: AbortSignal;
  deliver: (text?: string) => void;
  close: () => void;
}

function JoinSync({ target, bridge, signal, deliver, close }: JoinProps) {
  const api = useShell();
  const t = useT();
  const sources = useHostTree((s) => s.hostSources);
  const options = candidates(sources, target);
  const account = useCloudAccountState();
  const pair = api.platform.remoteHosts?.pairCloudHost;
  const entries = pair ? accountHosts(account) : [];
  const available = unpaired(entries, sources);
  const cloudName = useCloudHostName(entries, sources);
  const env = useDeviceEnvironment();
  const [destination] = useState(() => magpieScope(target));
  const [choice, select] = useState<{ kind: "paired" | "account"; key: string } | null>(() => {
    if (options.length === 1 && options[0]) return { kind: "paired", key: magpieScope(options[0]) };
    if (!options.length && available.length === 1 && available[0])
      return { kind: "account", key: accountChoice(account, available[0]) };
    return null;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<
    "magpie.syncUnavailable" | "magpie.syncSourceNotReady" | "magpie.connectFailed" | null
  >(null);
  const entry = choice?.kind === "account" ? entries.find((e) => accountChoice(account, e) === choice.key) : undefined;
  const picked = options.find((s) =>
    entry
      ? s.host?.id === entry.hostId && s.host.dataEpoch === entry.dataEpoch && s.publicKey === entry.hostPublicKey
      : choice?.kind === "paired" && magpieScope(s) === choice.key,
  );
  const connecting = entry && !picked && !available.includes(entry);
  const changed = choice?.kind === "account" && !entry;
  const checkRoute = entry && (!entry.online || !hasCloudRoute(entry) || !!account.lastHostsError);
  const status = useSyncSource(picked);
  const recheck = !!picked && (!status.ready || error === "magpie.syncSourceNotReady");
  const title = t("magpie.joinSync", { host: hostSourceLabel(target, t("host.localService")) });
  const open = (text?: string) => {
    // Closing the modal releases the app's inert state before the native
    // page tries to focus the passphrase input.
    flushSync(close);
    deliver(text);
  };
  const currentTarget = () =>
    !signal.aborted &&
    (api.ui.getState().magpieHostKey ?? target.key) === target.key &&
    api.host.directory?.clientForHost?.(target.key)?.magpie === bridge &&
    api.host.getState().hostSources?.some((s) => eligible(s) && magpieScope(s) === destination) === true;
  const connect = async () => {
    if (!entry || !pair || busy || !currentTarget()) return;
    setBusy(true);
    setError(null);
    try {
      if (connecting) {
        await api.host.directory?.recheck(entry.hostId, { reason: "manual" });
        return;
      }
      if (checkRoute) return await recheckCloudHost(api, entry);
      const fresh = await freshDirectorySession(account, entry);
      if (!fresh || !currentTarget() || !unpaired([entry], api.host.getState().hostSources).length)
        return setError("magpie.connectFailed");
      await pairCloudHostWithReview(api, pair, entry, fresh.accessToken, getDefaultDeviceName(env.os, env.formFactor));
      // Reuse the directory projection when the new grant goes live. Connecting
      // cannot also authorize exporting a sealed setup from the other machine.
    } catch {
      if (!signal.aborted) setError("magpie.connectFailed");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const join = async () => {
    if (!picked || busy || status.checking || signal.aborted) return;
    if (recheck) {
      setError(null);
      await status.refresh();
      return;
    }
    const directory = api.host.directory;
    const source = directory?.clientForHost?.(picked.key)?.magpie;
    const sourceScope = magpieScope(picked);
    const current = () => {
      const latest = getCloudAccountSnapshot();
      return (
        currentTarget() &&
        !!source &&
        (!entry ||
          (isCurrentCloudLogin(latest.session) &&
            accountHosts(latest).some((e) => accountChoice(latest, e) === choice?.key))) &&
        api.host.getState().hostSources?.some((s) => eligible(s) && magpieScope(s) === sourceScope) === true &&
        directory?.clientForHost?.(picked.key)?.magpie === source
      );
    };
    if (!source || !current()) return setError("magpie.syncUnavailable");
    setBusy(true);
    setError(null);
    try {
      // A Web open can start a gateway. Only attach to a freshly observed running source.
      const [from, to] = await Promise.all([source.status(signal), bridge.status(signal)]);
      if (!current() || !to.canEmbed || to.sync.state !== "off") return setError("magpie.syncUnavailable");
      if (!canCopySetup(from)) return setError("magpie.syncSourceNotReady");
      const text = await readSetup(source, signal, current);
      if (!text || !current()) return setError("magpie.syncUnavailable");
      open(text);
    } catch {
      if (!signal.aborted) setError("magpie.syncUnavailable");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  return (
    <>
      <WizardStep stepKey="sync">
        <WizardHead title={title} sub={t("magpie.joinHint")} />
        <WizardOptionGroup label={title}>
          {options.map((s) => (
            <WizardOptionCard
              key={magpieScope(s)}
              selected={s === picked}
              icon="server"
              disabled={busy}
              description={s === picked ? status.label : <SourceStatus source={s} />}
              title={hostSourceLabel(s, t("host.localService"))}
              onSelect={() => {
                select({ kind: "paired", key: magpieScope(s) });
                setError(null);
              }}
            />
          ))}
          {available.map((e) => (
            <WizardOptionCard
              key={e.hostId}
              selected={e === entry}
              icon="server"
              disabled={busy}
              description={[
                t("cloudAccount.title"),
                !e.online ? t("cloudAccount.hostOffline") : !hasCloudRoute(e) ? t("cloudAccount.setupNeeded") : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              title={cloudName(e)}
              onSelect={() => {
                select({ kind: "account", key: accountChoice(account, e) });
                setError(null);
              }}
            />
          ))}
        </WizardOptionGroup>
        {entry && !picked && (
          <p role="status">
            {t(
              connecting
                ? "cloudAccount.hostConnecting"
                : checkRoute
                  ? !entry.online
                    ? "cloudAccount.wakeOther"
                    : account.lastHostsError
                      ? "cloudAccount.directoryFailed"
                      : "cloudAccount.setupOther"
                  : "magpie.connectHint",
            )}
          </p>
        )}
        {(changed ||
          error ||
          (!options.length && !available.length && !connecting) ||
          (recheck && !status.checking)) && (
          <p className="err" role="alert">
            {t(changed ? "cloudLifecycle.changed" : (error ?? "magpie.syncSourceNotReady"))}
          </p>
        )}
      </WizardStep>
      <WizardFooter
        left={
          <button type="button" className="btn ghost" disabled={busy} onClick={() => open()}>
            {t("magpie.manualSync")}
          </button>
        }
        onCancel={close}
        primaryType="button"
        primaryLabel={t(
          recheck || connecting || (checkRoute && !picked)
            ? "magpie.recheck"
            : entry && !picked
              ? "cloudAccount.hostConnect"
              : "magpie.useSetup",
        )}
        primaryDisabled={!picked && !entry}
        primaryBusy={busy || status.checking}
        onPrimary={() => void (picked ? join() : connect())}
      />
    </>
  );
}

// The toolbar and Connections address the same mounted frame. Host changes
// dismiss its chooser and abort every pending read, including on a retry.
export function bindMagpieSync(
  api: ShellApi,
  scope: string,
  target: HostSourceSummary | undefined,
  bridge: Bridge,
  off: boolean,
  enableLogin: (() => Promise<void>) | null,
  deliver: JoinProps["deliver"],
) {
  let dismiss: (() => void) | undefined;
  let pending: AbortController | undefined;
  const action = {
    scope,
    setup: off,
    enableLogin,
    open() {
      if (api.ui.getState().magpieSync !== action || pending) return;
      if (
        !off ||
        !target ||
        !eligible(target) ||
        !api.host.directory ||
        (!candidates(api.host.getState().hostSources, target).length &&
          !(
            api.platform.remoteHosts?.pairCloudHost &&
            unpaired(accountHosts(getCloudAccountSnapshot()), api.host.getState().hostSources).length
          ))
      )
        return deliver();
      const controller = new AbortController();
      pending = controller;
      dismiss = api.overlays.dialog(
        (close) => (
          <JoinSync
            target={target}
            bridge={bridge}
            signal={controller.signal}
            deliver={deliver}
            close={() => {
              controller.abort();
              close();
            }}
          />
        ),
        {
          title: api.t("magpie.setupSync"),
          cls: "wiz",
          onClose: () => {
            controller.abort();
            pending = undefined;
            dismiss = undefined;
          },
        },
      );
    },
  };
  api.ui.setState({ magpieSync: action });
  return () => {
    pending?.abort();
    dismiss?.();
    if (api.ui.getState().magpieSync === action) api.ui.setState({ magpieSync: null });
  };
}
