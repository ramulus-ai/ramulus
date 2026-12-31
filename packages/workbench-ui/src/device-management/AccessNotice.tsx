import type { DeviceGrant, ManagementDomain } from "@ramulus/core";
import { formatDateTime, formatList } from "@ramulus/i18n/runtime";
import { useState } from "react";
import { useHostStore } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { WizardFooter, WizardHead, WizardStep } from "../ui/Wizard.tsx";
import type { useDeviceAccess } from "./access.ts";

type Access = ReturnType<typeof useDeviceAccess>;

export function DevicePermissions({ access: { grant, trust } }: { access: Access }) {
  const t = useT();
  const locale = useLocale();
  if (!grant) return null;
  return (
    <Disclosure variant="section" summary={t("host.permissionScope")} className="device-permissions">
      <div className="device-stack">
        <p>
          <strong>{grant.name}</strong> ·{" "}
          {formatList(
            grant.capabilities.map((c) => t(`host.cap.${c}`)),
            locale,
          )}
        </p>
        {trust ? (
          <>
            <p>
              {formatList(
                trust.domains.map((d) => t(`management.${d}`)),
                locale,
              )}
            </p>
            <p>{t("management.until", { date: formatDateTime(trust.expiresAt, locale) })}</p>
          </>
        ) : null}
        <p className="dim">{t("management.reviewDevice", { id: grant.id })}</p>
      </div>
    </Disclosure>
  );
}

function AccessSteps({
  host,
  grant,
  domain,
}: {
  host: string;
  grant: DeviceGrant;
  domain?: ManagementDomain | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const pair = grant.scope !== "full";
  const missing = (["operate", "admin"] as const).filter((cap) => !grant.capabilities.includes(cap));
  return (
    <ol className="device-access-steps">
      <li>
        <Icon name="monitor" />
        <div>
          <strong>{t("management.onHost", { host })}</strong>
          <p>
            {t("set.title")} › {t("set.peers")} › {t(pair ? "host.createInvite" : "host.authorizedDevices")}
          </p>
        </div>
      </li>
      <li>
        <Icon name={pair ? "link" : "sliders"} />
        <div>
          <strong>{t(pair ? "management.pairDevice" : "management.editDevice", { device: grant.name })}</strong>
          {pair ? (
            <p>{t("management.newScope", { scope: t("host.invite.scopeFullShort") })}</p>
          ) : (
            <>
              {missing.length ? (
                <p>
                  {t("management.needs", {
                    permissions: formatList(
                      missing.map((cap) => t("management.option", { name: t(`host.cap.${cap}`) })),
                      locale,
                      { style: "long" },
                    ),
                  })}
                </p>
              ) : null}
              <p>
                {domain
                  ? t("management.enableDomain", { setting: t(`management.${domain}`) })
                  : t("management.enableOptions")}
              </p>
            </>
          )}
        </div>
      </li>
    </ol>
  );
}

export function AccessNotice({
  access,
  moved,
  domain,
  close,
}: {
  access: Access;
  moved: boolean;
  domain?: ManagementDomain | undefined;
  close?: (() => void) | undefined;
}) {
  const t = useT();
  const store = useHostStore();
  const { live, source, grant, refresh, trust } = access;
  const host = access.name || t("create.ws.hostRemote");
  const [checkState, setCheckState] = useState<"idle" | "checking" | "checked" | "failed">("idle");
  const busy = checkState === "checking";
  const state = moved ? "moved" : access.state;
  const ready = state === "ready";
  const defaults = domain === "defaults";
  const enabled = ready && defaults && trust?.domains.includes("defaults") && !!access.client?.deviceManagement;
  const canOperate = grant?.capabilities.includes("operate");
  const retryConnection = state === "offline" && !live;
  const canReconnect = source
    ? source.enabled && !!store.directory
    : !store.directory && !!access.client && !!store.recheck;
  const canCheck = retryConnection ? canReconnect : !enabled && (ready || state === "offline") && !!refresh;
  const check = async () => {
    setCheckState("checking");
    try {
      if (retryConnection) {
        if (source) await store.directory?.recheck(source.key, { reason: "manual" });
        else await store.recheck?.({ resetBackoff: true, force: true, waitForAttempt: true });
      } else {
        await refresh?.();
      }
      setCheckState("checked");
    } catch {
      setCheckState("failed");
    }
  };

  function heading() {
    switch (state) {
      case "moved":
        return <WizardHead title={t("management.hostChanged")} sub={t("management.reopen")} />;
      case "loading":
        return <WizardHead title={t("management.loading")} sub={host} />;
      case "offline": {
        if (live) return <WizardHead title={t("management.checkFailed", { host })} sub={t("management.retryHint")} />;
        const hint =
          source?.enabled === false
            ? "conn.guide.pausedBody"
            : checkState === "checked"
              ? "management.offline"
              : "management.reconnectHint";
        return <WizardHead title={t("management.hostDisconnected", { host })} sub={t(hint)} />;
      }
      case "denied":
        return <WizardHead title={t("management.accessChanged", { host })} sub={t("management.reauthorize")} />;
      case "unsupported":
        return <WizardHead title={t("management.hostOnly")} sub={t("management.local", { host })} />;
      case "ready":
        if (enabled) return <WizardHead title={t("management.defaultsReady")} sub={t("management.defaultsHint")} />;
        return (
          <WizardHead
            title={t(defaults ? "management.defaultsLocked" : "management.restricted")}
            sub={t(
              !canOperate ? "management.viewOnly" : defaults ? "management.conversationHint" : "management.ownerHint",
            )}
          />
        );
    }
  }
  const action = t(retryConnection ? "host.recheck" : ready ? "management.checkAgain" : "common.retry");
  return (
    <div className={close ? "wiz-form" : "device-section"}>
      <WizardStep stepKey={state} cls="device-access">
        <div className="device-access-head" role="status">
          <span className="device-access-icon">
            {state === "loading" ? (
              <span className="spin" />
            ) : (
              <Icon name={enabled ? "check" : state === "offline" ? "server" : "lock"} />
            )}
          </span>
          {heading()}
        </div>
        {ready && !enabled && grant ? <AccessSteps host={host} grant={grant} domain={domain} /> : null}
        {!moved && grant ? <DevicePermissions access={access} /> : null}
        {ready && !enabled && checkState === "checked" ? <p role="status">{t("management.stillLimited")}</p> : null}
        {checkState === "failed" ? <p role="alert">{t("management.offline")}</p> : null}
        {!close && canCheck ? (
          <button className="btn" type="button" disabled={busy} aria-busy={busy} onClick={check}>
            {busy ? <span className="spin" /> : null}
            {action}
          </button>
        ) : null}
      </WizardStep>
      {close ? (
        <WizardFooter
          onCancel={canCheck ? close : undefined}
          cancelLabel={t("common.close")}
          primaryType="button"
          primaryLabel={canCheck ? action : t("common.close")}
          primaryBusy={busy}
          onPrimary={canCheck ? check : close}
        />
      ) : null}
    </div>
  );
}
