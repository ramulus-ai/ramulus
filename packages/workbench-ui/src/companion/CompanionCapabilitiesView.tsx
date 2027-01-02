import { type CompanionRef, type McpHealthReport, splitHostScope } from "@ramulus/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ComposioLoginWizard, ConnectorsPanel } from "../destinations/library/ConnectorsPanel.tsx";
import { formatUserError } from "../errors.ts";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { ServiceBrandIcon, ServiceBrandSvg } from "../ui/ServiceBrandIcon.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { CompanionSkillList } from "./CompanionSkillList.tsx";
import { sameCompanionRef } from "./companion-ref.ts";
import { openCompanionSkillMarket, openCompanionViewTab } from "./keys.ts";
import {
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionSummary,
  useCompanionsDirectory,
  useSelectedCompanionConfig,
} from "./use-companion.ts";
import { useCompanionComposio } from "./use-companion-composio.ts";
import { useCompanionSkills } from "./use-companion-skills.ts";

export interface CompanionCapabilitiesViewProps {
  companionRef?: CompanionRef | null;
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
  const current = companionRef ?? companion;
  const model = useCompanionSkills(sameCompanionRef(config, current) ? config : null, hostDefaults);

  if (!companion || !sameCompanionRef(companion, current)) return null;

  const online = config ? model.online : conn.online;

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

        {model.config ? (
          <CompanionCapabilitiesSection
            key={JSON.stringify([companion.hostId, companion.dataEpoch, companion.companionId])}
            companionName={companion.name}
            companionRef={companionRef ?? companion}
            model={model}
            disabled={!online}
            onOpenLibrary={() => openCompanionSkillMarket(api, companion.companionId)}
          />
        ) : !config && !configError ? (
          <SurfacePending variant="lines" />
        ) : null}
      </div>
    </div>
  );
}

function CompanionCapabilitiesSection({
  companionName,
  companionRef,
  model,
  disabled,
  onOpenLibrary,
}: {
  companionName: string;
  companionRef: CompanionRef;
  model: ReturnType<typeof useCompanionSkills>;
  disabled: boolean;
  onOpenLibrary: () => void;
}) {
  const { config, resources, empty } = model;
  const api = useShell();
  const t = useT();
  const hostStore = useHostStore();
  const mcpOAuthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);
  const { owner, status: composio, reason, onConnected } = useCompanionComposio(config, companionRef);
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
  const [signingInId, setSigningInId] = useState<string | null>(null);

  useEffect(() => {
    void mcpOAuthSeq;
    let alive = true;
    if (owner && resources.some((entry) => entry.resource.kind === "mcp") && hostStore.client.libraryMcpHealth) {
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
  }, [hostStore.client, resources, mcpOAuthSeq, owner]);

  const linkedApps = useMemo(
    () => (composio?.toolkits ?? []).filter((toolkit) => toolkit.status === "connected"),
    [composio?.toolkits],
  );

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
  const addSkill = model.canAddSkills ? (
    <button type="button" className="btn sm primary" onClick={onOpenLibrary}>
      <Icon name="plus" cls="xs" />
      {t("library.add.skill")}
    </button>
  ) : null;
  return (
    <>
      <section className="companion-card companion-cfg-section companion-capability-selection">
        <div className="companion-section-head">
          <h2>{t("companion.cfg.skillsAndTools")}</h2>
          {!empty ? addSkill : null}
        </div>

        <CompanionSkillList
          model={model}
          disabled={disabled}
          healthById={healthById}
          signingInId={signingInId}
          onSignIn={hostStore.client.libraryMcpOAuthStart ? handleOAuthSignIn : undefined}
        />
        {empty ? (
          <div className="companion-capability-empty">
            <Icon name="link" cls="sm" />
            <span>{t(model.canAddSkills ? "companion.cfg.noCompanionCaps" : "companion.cfg.manageLocally")}</span>
            {addSkill}
          </div>
        ) : null}
      </section>

      <section className="companion-card companion-cfg-section companion-capability-connector">
        <div className="companion-capability-item">
          <ServiceBrandSvg slug="composio" className="companion-composio-mark" />
          <div className="companion-composio-copy">
            <strong>
              {t("library.connectors.composioTitle")}
              {reason && reason !== "common.loading" ? <span>{t(reason)}</span> : null}
            </strong>
            <span>
              {reason === "common.loading" ? (
                <SurfacePending variant="value" />
              ) : composio?.connected ? (
                t("library.connectors.connected")
              ) : (
                t("companion.cfg.composioDisconnected")
              )}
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
            <div className="companion-connector-actions">
              {!composio.connected ? (
                <button type="button" className="btn sm ghost" disabled={disabled} onClick={() => setShowApps(true)}>
                  {t("library.connectors.browseApps")}
                </button>
              ) : null}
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
            </div>
          ) : null}
        </div>
      </section>
    </>
  );
}
