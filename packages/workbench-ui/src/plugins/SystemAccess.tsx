import { type PluginInstallation, type PluginSystemAccess, type PluginToolAccess, splitHostScope } from "@ramulus/core";
import { useState } from "react";
import { useVisibleHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { useNow } from "../workbench/use-now.ts";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { PluginProblem } from "./PluginView.tsx";

export function SystemAccess({
  item,
  target,
  access,
  actionId,
  service,
  refresh,
}: {
  item: PluginInstallation;
  target: PluginTarget;
  access: PluginSystemAccess | undefined;
  actionId: string;
  service?: boolean;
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
            access.loadFailed ? t("plugins.hostLoadFailed") : null,
            t("plugins.systemRisk", { principal }),
            members ? t("plugins.sharedWith", { members }) : null,
            agent ? `${t("plugins.allowAgent")} · ${actionId}` : null,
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
        actionId,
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
      {access.loadFailed ? (
        <div className="plugin-warning" role="status">
          {t("plugins.hostLoadFailed")}
        </div>
      ) : null}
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
      {trusted && service ? (
        <ServiceControl item={item} target={target} serviceId={actionId} access={access} refresh={refresh} />
      ) : null}
      {trusted && !service ? (
        <AgentTools
          target={target}
          actionId={actionId}
          access={access}
          disabled={disabled}
          change={(agent) => change(true, agent)}
        />
      ) : null}
      {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
    </div>
  );
}
function AgentTools({
  target,
  actionId,
  access,
  disabled,
  change,
}: {
  target: PluginTarget;
  actionId: string;
  access: PluginToolAccess;
  disabled: boolean;
  change: (agent: { id: string; title: string }) => void;
}) {
  const t = useT();
  // A previously shared Agent can become read-only, archived or absent.
  // The owner must still be able to remove its grant without re-enabling it.
  const visible = useVisibleHostTree((state) => state.agents);
  const companions = useVisibleHostTree((state) => state.allCompanions ?? state.companions);
  const titles = new Map(
    visible
      .filter((agent) => agent.workspaceId === target.address)
      .map((agent) => [splitHostScope(agent.id).rawId, agent.title]),
  );
  const owner = target.sourceHost;
  if (owner) {
    const scope = splitHostScope(target.address).sourceKey;
    for (const companion of companions ?? []) {
      const { sourceKey, rawId } = splitHostScope(companion.companionId);
      if (sourceKey === scope && companion.hostId === owner.hostId && companion.dataEpoch === owner.dataEpoch)
        titles.set(rawId, t("sel.target.companion", { name: companion.name }));
    }
  }
  const candidates = new Set([...access.eligible, ...access.agents]);
  const agents = [...new Set([...titles.keys()].filter((id) => candidates.has(id)).concat(access.agents))];
  if (!agents.length) return null;
  return (
    <Disclosure
      variant="card"
      summary={
        <>
          {t("plugins.allowAgent")} · <bdi>{actionId}</bdi>
        </>
      }
    >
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
      <AgentTools
        target={target}
        actionId={actionId}
        access={access}
        disabled={busy || !target.online}
        change={change}
      />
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
  const retryAt = !service && access.serviceIssue === "host_cooldown" ? access.serviceRetryAt : undefined;
  const waiting = !!retryAt && retryAt > Date.now();
  const now = useNow(waiting);
  const paused = waiting && retryAt > now;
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
      {paused ? (
        <PluginProblem reason="host_cooldown" retryAt={retryAt} refresh={refresh} />
      ) : !service && access.serviceIssue && access.serviceIssue !== "host_cooldown" ? (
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
        <button type="button" className="btn sm" onClick={change} disabled={busy || !target.online || stop || paused}>
          {t(service ? "plugins.stopService" : "plugins.startService")}
        </button>
      </div>
      {service?.worker ? (
        <div className="plugin-caption num">
          {t("plugins.serviceWorker", {
            pid: String(service.worker.pid),
            time: new Intl.DateTimeFormat(locale, { timeStyle: "medium" }).format(service.worker.lastActivityAt),
          })}
        </div>
      ) : null}
      {failure ? <PluginProblem reason={failure} refresh={refresh} /> : null}
    </div>
  );
}
