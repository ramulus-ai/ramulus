import type { HostSourceSummary } from "@ramulus/client";
import { type CloudHostDirectoryEntry, parseCloudHostRoutes, type TeamSharingStatus } from "@ramulus/core";
import { formatDateTime, formatList, formatNumber } from "@ramulus/i18n/runtime";
import { useState } from "react";
import { useCloudHostName } from "../../host/display-names.ts";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import {
  type CloudAccountSnapshot,
  getRecentCloudDirectoryHosts,
  refreshCloudDirectoryAndHeal,
} from "../../model/use-cloud-account.ts";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { HostMark } from "../../workbench/teams/TeamMarks.tsx";
import { Row } from "../controls.tsx";
import type { DirectoryProps } from "./Directory.tsx";
import { directRoutes, machineIdentity, matchesMachine } from "./routes.ts";

export function MyHosts({
  team,
  account,
  entries,
  sources,
  status,
  run,
  update,
}: DirectoryProps & {
  account: CloudAccountSnapshot | undefined;
  entries: readonly CloudHostDirectoryEntry[];
  sources: readonly HostSourceSummary[] | undefined;
  status: TeamSharingStatus | undefined;
}) {
  const t = useT(),
    locale = useLocale(),
    shell = useShell();
  const [expanded, setExpanded] = useState(false);
  const cloudName = useCloudHostName(entries, sources);
  if (team.me.role !== "admin") return null;
  const used = new Set([
    status?.host.hostId,
    ...(sources?.flatMap((source) => (source.local ? [source.host?.id ?? source.key] : [])) ?? []),
    ...team.hosts.map((h) => h.hostId),
    ...(team.requests ?? []).map((r) => r.hostId),
  ]);
  const choices = entries.flatMap((entry) => {
    const host = machineIdentity(entry);
    if (!host || used.has(host.hostId)) return [];
    used.add(host.hostId);
    return [{ entry, host }];
  });
  const refresh = () => void refreshCloudDirectoryAndHeal(shell.host);
  return (
    <>
      {team.requests?.map((request) => {
        const here = status?.host.hostId === request.hostId;
        const stale = here && status && !matchesMachine(status.host, request);
        if (here && !stale && !status?.registration) return null;
        const deadline = formatDateTime(request.expiresAt, locale, { hour: "numeric", minute: "2-digit" });
        return (
          <Row
            key={request.enrollmentId}
            cls="tm-request tm-machine"
            leading={<HostMark host={request} />}
            title={
              <span className="rt-title">
                {request.name}
                <small className="tm-sync" data-pending="true">
                  <Icon name="clock" />
                  {t("team.waitForHost")}
                </small>
              </span>
            }
            sub={
              <span role="status">
                {stale ? t("team.staleHost") : t("team.pendingHost", { name: request.name })}{" "}
                {t("team.until", { time: deadline })}
              </span>
            }
          >
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => run(() => update({ type: "removeHost", enrollmentId: request.enrollmentId }))}
            >
              {t("team.cancelRequest")}
            </button>
          </Row>
        );
      })}
      {account && (
        <Disclosure
          variant="section"
          className="set-disc-in-group tm-mine"
          summary={t("team.myMachines")}
          trailing={account.loadingHosts ? <span className="spin" /> : formatNumber(choices.length, locale)}
          open={expanded}
          onToggle={(open) => {
            setExpanded(open);
            if (open && (account.lastHostsError || !getRecentCloudDirectoryHosts())) refresh();
          }}
        >
          <div className="tm-fleet-head">
            <small role="status">
              {account.lastHostsError
                ? t("cloudAccount.directoryFailed")
                : choices.length
                  ? t("team.requestHint")
                  : account.loadingHosts
                    ? t("team.cloudWait")
                    : t("team.mineNone")}
            </small>
            <button
              type="button"
              className="ibtn"
              aria-label={t("team.refresh")}
              disabled={account.loadingHosts}
              onClick={refresh}
            >
              <Icon name="reload" />
            </button>
          </div>
          {choices.map(({ entry, host }) => {
            const routes = directRoutes(parseCloudHostRoutes(entry.routes));
            const paths = [
              ...new Set(
                routes.map((route) => (route.kind === "tailscale" ? t("host.path.tailscale") : t("host.path.direct"))),
              ),
            ];
            return (
              <Row
                key={host.hostId}
                cls="tm-machine"
                leading={<HostMark host={host} />}
                title={cloudName(entry)}
                sub={
                  <>
                    {t(entry.online ? "cloudAccount.hostOnline" : "cloudAccount.hostOffline")} ·{" "}
                    {paths.length ? formatList(paths, locale) : t("team.needsDirect")}
                  </>
                }
              >
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => run(() => update({ type: "requestHost", host }))}
                >
                  <Icon name="plus" cls="sm" />
                  {t("team.prepareHost")}
                </button>
              </Row>
            );
          })}
        </Disclosure>
      )}
    </>
  );
}
