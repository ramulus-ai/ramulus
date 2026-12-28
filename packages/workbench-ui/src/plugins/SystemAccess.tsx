import { type PluginInstallation, type PluginSystemAccess, type PluginToolAccess, splitHostScope } from "@ramulus/core";
import { useState } from "react";
import { useVisibleHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { PluginProblem } from "./PluginView.tsx";

export function SystemAccess({
  item,
  target,
  access,
  serviceId,
  refresh,
}: {
  item: PluginInstallation;
  target: PluginTarget;
  access: PluginSystemAccess | undefined;
  serviceId?: string | undefined;
  refresh: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const overlays = useOverlays();

  const { busy, failure, perform } = usePluginMutation();
  if (!target.operator || !access) return <PluginProblem reason="unavailable" refresh={refresh} />;
  const { trusted, principal, version, digest } = access;
  const members = access.members.map((member) => [member.title, member.digest.slice(0, 8)].join(" · ")).join(", ");
  const change = (enable: boolean, agent?: { id: string; title: string }) =>
    void perform(async () => {
      const grant = agent && !access.agents.includes(agent.id);
      const title = agent ? agent.title : t(enable ? "plugins.trustVersion" : "plugins.revokeTrust");
      if (
        enable &&
        (!agent || grant) &&
        !(await overlays.confirm({
          title,
          danger: true,
          body: [
            item.title,
            target.workspaceName ?? item.workspaceId,
            item.digest.slice(0, 12),
            t("plugins.systemRisk", { principal }),
            members ? t("plugins.sharedWith", { members }) : null,
            agent ? t("plugins.allowAgent") : null,
          ]
            .filter(Boolean)
            .join(" · "),
        }))
      )
        return;
      const allowed = agent
        ? grant
          ? [...access.agents, agent.id]
          : access.agents.filter((id) => id !== agent.id)
        : [];
      const response = await sendPlugin(target, "plugin.host.trust", {
        workspaceId: target.workspaceId,
        installationId: item.installationId,
        digest: item.digest,
        expectedGeneration: item.generation,
        binding: access.binding,
        trusted: enable,
        agents: allowed.filter((id) => access.eligible.includes(id)),
      });
      if (response.installationId !== item.installationId || response.generation !== String(item.generation))
        throw Error("outcome_unknown");
      refresh();
    });
  const disabled = busy || !target.online;
  return (
    <div className="plugin-stack">
      <div className="plugin-line">
        <strong className="plugin-grow">{t("plugins.systemAccess")}</strong>
        <button type="button" className="btn sm" disabled={disabled} onClick={() => change(!trusted)}>
          {t(trusted ? "plugins.revokeTrust" : "plugins.trustVersion")}
        </button>
      </div>
      <div className="plugin-caption">
        Bun {version} ·{" "}
        {new Intl.NumberFormat(locale, { style: "unit", unit: "megabyte", maximumFractionDigits: 1 }).format(
          access.bytes / 1e6,
        )}{" "}
        · <code>{digest.slice(0, 12)}</code> · <bdi>{target.workspaceName ?? item.workspaceId}</bdi>
      </div>
      <div className="plugin-warning">{t("plugins.systemRisk", { principal })}</div>
      {members ? <div className="plugin-caption">{t("plugins.sharedWith", { members })}</div> : null}
      {trusted && serviceId ? (
        <ServiceControl item={item} target={target} serviceId={serviceId} access={access} refresh={refresh} />
      ) : null}
      {trusted && !serviceId ? (
        <AgentTools target={target} access={access} disabled={disabled} change={(agent) => change(true, agent)} />
      ) : null}
      {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
    </div>
  );
}
function AgentTools({
  target,
  access,
  disabled,
  change,
}: {
  target: PluginTarget;
  access: PluginToolAccess;
  disabled: boolean;
  change: (agent: { id: string; title: string }) => void;
}) {
  const t = useT();
  // A previously shared Agent can become read-only, archived or absent.
  // The owner must still be able to remove its grant without re-enabling it.
  const visible = useVisibleHostTree((state) => state.agents);
  const titles = new Map(
    visible
      .filter((agent) => agent.workspaceId === target.address)
      .map((agent) => [splitHostScope(agent.id).rawId, agent.title]),
  );
  const candidates = new Set([...access.eligible, ...access.agents]);
  const agents = [...new Set([...titles.keys()].filter((id) => candidates.has(id)).concat(access.agents))];
  if (!agents.length) return null;
  return (
    <Disclosure variant="card" summary={t("plugins.allowAgent")}>
      <div className="plugin-stack">
        {agents.map((id) => {
          const title = titles.get(id) || id;
          const allowed = access.agents.includes(id);
          return (
            <div className="plugin-line" key={id}>
              <bdi className="plugin-grow">{title}</bdi>
              <button
                type="button"
                role="switch"
                aria-label={title}
                aria-checked={allowed}
                className={allowed ? "switch on" : "switch"}
                disabled={disabled}
                onClick={() => change({ id, title })}
              />
            </div>
          );
        })}
      </div>
    </Disclosure>
  );
}
export function ToolAccess({
  target,
  access,
  item,
  actionId,
  refresh,
}: {
  target: PluginTarget;
  access: PluginToolAccess;
  item: PluginInstallation;
  actionId: string;
  refresh: () => void;
}) {
  const t = useT();
  const overlays = useOverlays();
  const { busy, perform, failure } = usePluginMutation();
  if (!target.operator) return null;
  const change = ({ id, title }: { id: string; title: string }) =>
    void perform(async () => {
      const enabled = !access.agents.includes(id);
      if (
        enabled &&
        !(await overlays.confirm({
          title: t("plugins.allowAgent"),
          body: [title, target.workspaceName ?? item.workspaceId, item.title, actionId, item.digest.slice(0, 12)].join(
            " · ",
          ),
        }))
      )
        return;
      try {
        const receipt = await sendPlugin(target, "plugin.tool.access", {
          workspaceId: target.workspaceId,
          installationId: item.installationId,
          digest: item.digest,
          expectedGeneration: item.generation,
          actionId,
          agentId: id,
          binding: access.binding,
          enabled,
        });
        if (receipt.installationId !== item.installationId || receipt.generation !== String(item.generation))
          throw Error("outcome_unknown");
      } finally {
        refresh();
      }
    });
  return (
    <>
      <AgentTools target={target} access={access} disabled={busy || !target.online} change={change} />
      {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
    </>
  );
}
function ServiceControl({
  target,
  item,
  access,
  serviceId,
  refresh,
}: {
  target: PluginTarget;
  item: PluginInstallation;
  access: PluginSystemAccess;
  serviceId: string;
  refresh: () => void;
}) {
  const { service } = access;
  const locale = useLocale();
  const t = useT();
  const overlays = useOverlays();
  const { busy, perform, failure } = usePluginMutation();
  const [minutes, choose] = useState(15);
  const stop = service?.state === "stopping";
  const unknown = !service && access.serviceIssue === "outcome_unknown";
  const issueRunId = access.serviceIssueRunId;
  const expires = service && new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(service.expiresAt);
  const change = () =>
    void perform(async () => {
      const scope = {
        workspaceId: target.workspaceId,
        installationId: item.installationId,
        expectedGeneration: item.generation,
        serviceId,
      };
      try {
        if (service) {
          const result = await sendPlugin(target, "plugin.service.stop", { ...scope, runId: service.runId });
          if (result.runId !== service.runId) throw Error("outcome_unknown");
        } else if (
          await overlays.confirm({
            title: t("plugins.startService"),
            body: t("plugins.serviceConfirm", {
              name: item.title,
              service: serviceId,
              minutes,
              principal: access.principal,
            }),
            danger: true,
          })
        ) {
          const result = await sendPlugin(target, "plugin.service.start", {
            ...scope,
            seconds: minutes * 60,
            digest: item.digest,
            binding: access.binding,
          });
          if (!result.runId) throw Error("outcome_unknown");
        }
      } finally {
        refresh();
      }
    });
  return (
    <div className="plugin-stack plugin-service">
      {!service && access.serviceIssue ? (
        <>
          <PluginProblem
            reason={access.serviceIssue === "outcome_unknown" ? "service_unknown" : "service_interrupted"}
            refresh={refresh}
          />
          {unknown && issueRunId ? (
            <button
              type="button"
              className="btn sm"
              disabled={busy || !target.online}
              onClick={() =>
                void perform(async () => {
                  if (
                    !(await overlays.confirm({
                      title: t("plugins.serviceReconcile"),
                      body: t("plugins.serviceReconcileConfirm", { service: serviceId, name: item.title }),
                      danger: true,
                    }))
                  )
                    return;
                  const result = await sendPlugin(target, "plugin.service.reconcile", {
                    workspaceId: target.workspaceId,
                    installationId: item.installationId,
                    expectedGeneration: item.generation,
                    serviceId,
                    runId: issueRunId,
                    digest: item.digest,
                    binding: access.binding,
                  });
                  if (result.runId !== issueRunId) throw Error("outcome_unknown");
                  refresh();
                })
              }
            >
              {t("plugins.serviceReconcile")}
            </button>
          ) : null}
        </>
      ) : null}
      <div className="plugin-line">
        {service ? (
          <span role="status" className="plugin-grow">
            {stop
              ? t("plugins.serviceStopping")
              : service.state === "starting"
                ? t("plugins.serviceStarting")
                : t("plugins.serviceUntil", { time: expires ?? "" })}
          </span>
        ) : (
          <div className="plugin-line plugin-grow">
            <span className="plugin-caption">{t("plugins.serviceDuration")}</span>
            {[5, 15, 60].map((n) => (
              <button
                type="button"
                key={n}
                disabled={busy}
                className={n === minutes ? "btn sm primary" : "btn sm"}
                aria-pressed={n === minutes}
                onClick={() => choose(n)}
              >
                {t("plugins.serviceMinutes", { minutes: n })}
              </button>
            ))}
          </div>
        )}
        <button type="button" className="btn sm" onClick={change} disabled={busy || !target.online || stop}>
          {t(service ? "plugins.stopService" : "plugins.startService")}
        </button>
      </div>
      {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
    </div>
  );
}
