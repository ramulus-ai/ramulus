import {
  type CompanionInstanceConfig,
  type CompanionLibraryBinding,
  type CompanionRef,
  type HostCompanionDefaults,
  isCompanionLibraryEntryEnabled,
  type LibraryEntry,
  type McpHealthReport,
  splitHostScope,
} from "@ramulus/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ComposioLoginWizard, ConnectorsPanel } from "../destinations/library/ConnectorsPanel.tsx";
import { LibraryItemIcon, libraryEntryIconProps } from "../destinations/library/LibraryItemIcon.tsx";
import { formatUserError } from "../errors.ts";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useEnsureDeferredSnapshot, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { ServiceBrandIcon } from "../ui/ServiceBrandIcon.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { openCompanionViewTab } from "./keys.ts";
import {
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionActions,
  useCompanionSummary,
  useCompanionsDirectory,
  useSelectedCompanionConfig,
} from "./use-companion.ts";
import { useCompanionComposio } from "./use-companion-composio.ts";

export interface CompanionCapabilitiesViewProps {
  companionRef?: CompanionRef | null;
}

const EMPTY_LIBRARY: readonly LibraryEntry[] = [];

type CapabilityKind = "skill" | "mcp";

function replaceBinding(
  bindings: readonly CompanionLibraryBinding[],
  entryId: string,
  mode: CompanionLibraryBinding["mode"],
): CompanionLibraryBinding[] {
  return [
    ...bindings.filter((binding) => binding.entryId !== entryId),
    {
      entryId,
      mode,
      pinnedRevision: bindings.findLast((binding) => binding.entryId === entryId)?.pinnedRevision ?? null,
    },
  ];
}

function removeBinding(bindings: readonly CompanionLibraryBinding[], entryId: string): CompanionLibraryBinding[] {
  return bindings.filter((binding) => binding.entryId !== entryId);
}

function bindingFor(bindings: readonly CompanionLibraryBinding[], entryId: string) {
  return bindings.findLast((binding) => binding.entryId === entryId) ?? null;
}

export function CompanionCapabilitiesView({ companionRef }: CompanionCapabilitiesViewProps) {
  const api = useShell();
  const t = useT();
  const conn = useConnectionOverview();
  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const summaryState = useCompanionSummary(companionRef);
  const companion =
    summaryState.companion ??
    resolveCompanionFromList(allCompanions, companionRef, primaryCompanion?.companionId) ??
    null;
  const companionId = companion?.companionId ?? (companionRef ? rawCompanionId(companionRef.companionId) : null);
  const { config, hostDefaults, error: configError, refresh } = useSelectedCompanionConfig(companionId);
  const { configure } = useCompanionActions();
  const directory = api.host.directory;
  const source = useHostTree((s) => s.hostSources?.find((item) => item.host?.id === companion?.hostId));
  useEnsureDeferredSnapshot(true, "library");
  const library = useHostTree((s) =>
    source && directory?.hostState ? (directory.hostState(source.key)?.library ?? EMPTY_LIBRARY) : s.library,
  );

  if (!companion) return null;

  const openLibrary = () => {
    api.ui.getState().set((state) => ({
      filter: {
        ...state.filter,
        "library:sec": "market",
        "library:marketKind": "skills",
        "library:returnCompanion": companion.companionId,
      },
    }));
    api.go("library");
  };
  const hostId = source?.host?.id ?? companion.hostId;
  const online = source ? source.enabled && source.connection === "live" : conn.online;

  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc companion-cfg-page companion-capabilities-page">
        {!online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}

        {configError && !config ? (
          <div className="notice err" role="alert">
            <span>{configError}</span>
            <button type="button" className="btn xs ghost" onClick={() => void refresh()}>
              {t("common.retry")}
            </button>
          </div>
        ) : null}

        <header className="companion-page-head">
          <div>
            <h1>{t("companion.cfg.capabilitiesFor", { name: companion.name })}</h1>
          </div>
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => openCompanionViewTab(api, "settings", { companionId: companion.companionId })}
          >
            <Icon name="sliders" cls="xs" />
            <span>{t("companion.view.settings")}</span>
          </button>
        </header>

        {config ? (
          <CompanionCapabilitiesSection
            key={JSON.stringify([companion.hostId, companion.dataEpoch, companion.companionId])}
            companionName={companion.name}
            companionRef={companionRef ?? companion}
            config={config}
            defaults={hostDefaults}
            library={library}
            hostId={hostId}
            disabled={!online}
            onOpenLibrary={openLibrary}
            onConfigure={configure}
          />
        ) : null}
      </div>
    </div>
  );
}

export function CompanionCapabilitiesSection({
  companionName,
  companionRef,
  config,
  defaults,
  library,
  hostId,
  disabled,
  onOpenLibrary,
  onConfigure,
}: {
  companionName: string;
  companionRef?: CompanionRef;
  config: CompanionInstanceConfig | null;
  defaults: HostCompanionDefaults | null;
  library: readonly LibraryEntry[];
  hostId: string | null;
  disabled: boolean;
  onOpenLibrary: () => void;
  onConfigure: (
    companionId: string,
    patch: { libraryBindings: CompanionLibraryBinding[] },
    options?: { hostId?: string | null },
  ) => Promise<{ error: string | null }>;
}) {
  const api = useShell();
  const t = useT();
  const hostStore = useHostStore();
  const mcpOAuthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);
  const {
    owner,
    status: composio,
    reason,
    onConnected,
  } = useCompanionComposio(config?.hostId === hostId ? config : null, companionRef);
  const [showApps, setShowApps] = useState(false);
  const closeLogin = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!owner || reason) return;
    return () => {
      setShowApps(false);
      closeLogin.current?.();
      closeLogin.current = null;
    };
  }, [owner, reason]);
  const [healthById, setHealthById] = useState<Map<string, McpHealthReport>>(() => new Map());
  const [savingId, setSavingId] = useState<string | null>(null);
  const [signingInId, setSigningInId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void mcpOAuthSeq;
    let alive = true;
    if (owner && library.some((entry) => entry.resource.kind === "mcp") && hostStore.client.libraryMcpHealth) {
      void hostStore.client
        .libraryMcpHealth()
        .then((list) => {
          if (alive)
            setHealthById(
              new Map(
                list.flatMap((report) => {
                  const { scope, rawId } = splitHostScope(report.entryId);
                  return !scope || scope === splitHostScope(owner.companionId).scope ? [[rawId, report] as const] : [];
                }),
              ),
            );
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [hostStore.client, library, mcpOAuthSeq, owner]);

  const resources = useMemo(
    () =>
      library.filter(
        (entry) =>
          !entry.disabled && !entry.offHere && (entry.resource.kind === "skill" || entry.resource.kind === "mcp"),
      ),
    [library],
  );
  const sharedBindings = defaults?.libraryBindings ?? [];
  const companionBindings = config?.libraryBindings ?? [];
  const linkedApps = useMemo(
    () => (composio?.toolkits ?? []).filter((toolkit) => toolkit.status === "connected"),
    [composio?.toolkits],
  );

  const saveResource = async (entry: LibraryEntry, nextEnabled: boolean) => {
    if (!config || savingId) return;
    setError(null);
    setSavingId(entry.id);
    const next = replaceBinding(companionBindings, entry.id, nextEnabled ? "enable" : "disable");
    const outcome = await onConfigure(config.companionId, { libraryBindings: next }, { hostId });
    if (outcome.error) setError(outcome.error);
    setSavingId(null);
  };

  const resetResource = async (entryId: string) => {
    if (!config || savingId) return;
    setError(null);
    setSavingId(entryId);
    const next = removeBinding(companionBindings, entryId);
    const outcome = await onConfigure(config.companionId, { libraryBindings: next }, { hostId });
    if (outcome.error) setError(outcome.error);
    setSavingId(null);
  };

  const openQuickComposioConnect = () => {
    if (!owner || !composio || disabled) return;
    if (composio.connected) {
      setShowApps(true);
      return;
    }
    closeLogin.current = api.overlays.dialog(
      (close) => (
        <ComposioLoginWizard
          scope={{
            kind: "companion",
            companionId: owner.companionId,
            companionName,
            companionTarget: "companion_scoped",
          }}
          autoStartOAuth
          onConnected={onConnected}
          onBrowseApps={() => setShowApps(true)}
          close={close}
        />
      ),
      {
        title: t("library.connectors.composioTitle"),
        cls: "wiz conn-login-dialog",
      },
    );
  };

  const handleOAuthSignIn = async (entryId: string) => {
    if (!hostStore.client.libraryMcpOAuthStart) return;
    setSigningInId(entryId);
    try {
      const flow = await hostStore.client.libraryMcpOAuthStart(healthById.get(entryId)?.entryId ?? entryId);
      openExternalUrl(flow.authUrl, api.platform);
      api.overlays.toast(t("library.connectors.waitingTitle"), { kind: "info" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setSigningInId(null);
    }
  };

  if (showApps && owner && composio && !disabled) {
    return (
      <>
        <div className="companion-section-head">
          <button type="button" className="btn sm" onClick={() => setShowApps(false)}>
            <Icon name="back" cls="xs" />
            {t("companion.cfg.backToCapabilities")}
          </button>
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => {
              setShowApps(false);
              onOpenLibrary();
            }}
          >
            <Icon name="globe" cls="xs" />
            {t("companion.cfg.browseSkills")}
          </button>
        </div>
        <ConnectorsPanel
          compact
          scope={{
            kind: "companion",
            companionId: owner.companionId,
            companionName,
            companionTarget: "companion_scoped",
          }}
          companionStatus={composio}
          onStatusChange={onConnected}
        />
      </>
    );
  }
  const canManage = !!owner && !disabled;
  const addCapabilities = () => (composio ? setShowApps(true) : onOpenLibrary());
  return (
    <>
      <section className="companion-card companion-cfg-section companion-capability-selection">
        <div className="companion-section-head">
          <div className="companion-cfg-sec-title">
            <span className="companion-cfg-sec-ic" aria-hidden="true">
              <Icon name="link" cls="xs" />
            </span>
            <div>
              <h2>{t("companion.cfg.skillsAndTools")}</h2>
            </div>
          </div>
          {resources.length > 0 && canManage ? (
            <button type="button" className="btn sm ghost" onClick={addCapabilities}>
              <Icon name="plus" cls="xs" />
              {t(composio ? "companion.cfg.addCapabilities" : "companion.cfg.browseSkills")}
            </button>
          ) : null}
        </div>

        {error ? (
          <div className="notice err" role="alert">
            {error}
          </div>
        ) : null}

        {resources.length === 0 ? (
          <div className="companion-capability-empty">
            <Icon name="link" cls="sm" />
            <span>
              {t(
                reason === "common.loading"
                  ? reason
                  : canManage
                    ? "companion.cfg.noCompanionCaps"
                    : "companion.cfg.manageLocally",
              )}
            </span>
            {canManage && reason !== "common.loading" ? (
              <button type="button" className="btn sm primary" onClick={addCapabilities}>
                <Icon name="plus" cls="xs" />
                {t(composio ? "companion.cfg.addCapabilities" : "companion.cfg.browseSkills")}
              </button>
            ) : null}
          </div>
        ) : (
          <div className="companion-capability-list">
            {resources.map((entry) => {
              const kind = entry.resource.kind as CapabilityKind;
              const shared = bindingFor(sharedBindings, entry.id);
              const own = bindingFor(companionBindings, entry.id);
              const enabled = isCompanionLibraryEntryEnabled(sharedBindings, companionBindings, entry.id);
              const isOverridden = own !== null;

              const health = kind === "mcp" ? healthById.get(entry.id) : undefined;
              const needsAuth = health?.status === "needs_auth";
              const sourceLabel = own
                ? t("companion.scope.companion_scoped")
                : shared
                  ? t("companion.scope.host_shared")
                  : t("companion.wsAccess.inherit");
              return (
                <div key={entry.id} className="companion-capability-item" data-enabled={enabled ? "true" : "false"}>
                  <LibraryItemIcon {...libraryEntryIconProps(entry)} size={34} />
                  <div className="companion-capability-item-copy">
                    <strong>{entry.resource.name}</strong>
                    <span>
                      {t(`companion.market.kind.${kind}`)} · {sourceLabel}
                      {health?.status === "ok" && health.tools.length > 0
                        ? ` · ${t("library.connectors.toolsReady", { count: health.tools.length })}`
                        : needsAuth
                          ? ` · ${t("companion.scope.needsSignIn")}`
                          : ""}
                    </span>
                  </div>
                  {isOverridden ? (
                    <button
                      type="button"
                      className="btn xs ghost companion-capability-reset"
                      disabled={disabled || !!savingId}
                      onClick={() => void resetResource(entry.id)}
                    >
                      <Icon name="reset" cls="xs" />
                      <span>{t("companion.wsAccess.inherit")}</span>
                    </button>
                  ) : null}
                  {needsAuth && hostStore.client.libraryMcpOAuthStart ? (
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={disabled || !!signingInId}
                      onClick={() => void handleOAuthSignIn(entry.id)}
                    >
                      {signingInId === entry.id ? <span className="spin" /> : <Icon name="externalLink" cls="xs" />}
                      <span>{t("library.market.signInOAuth")}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="switch"
                    className="switch"
                    aria-checked={enabled}
                    aria-label={entry.resource.name}
                    disabled={disabled || !!savingId}
                    onClick={() => void saveResource(entry, !enabled)}
                  />
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="companion-card companion-cfg-section companion-capability-connector">
        <div className="companion-capability-item">
          <ServiceBrandIcon name="composio" size={34} />
          <div className="companion-capability-item-copy">
            <strong>{t("library.connectors.composioTitle")}</strong>
            <span>
              {reason
                ? t(reason)
                : composio?.connected
                  ? t("library.connectors.connected")
                  : t("companion.cfg.composioDisconnected")}
            </span>
            {composio?.connected && linkedApps.length > 0 ? (
              <div className="companion-cap-app-chips">
                {linkedApps.slice(0, 5).map((toolkit) => (
                  <span key={toolkit.slug} className="companion-cap-app-chip">
                    <ServiceBrandIcon name={toolkit.iconRef || toolkit.slug} size={16} />
                    <span>{toolkit.name}</span>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
          {composio ? (
            <button
              type="button"
              className={resources.length || composio.connected ? "btn sm primary" : "btn sm ghost"}
              disabled={disabled}
              onClick={openQuickComposioConnect}
            >
              <Icon name="link" cls="xs" />
              <span>
                {composio.connected ? t("library.connectors.openConnectors") : t("library.connectors.connectCta")}
              </span>
            </button>
          ) : null}
        </div>
      </section>
    </>
  );
}
