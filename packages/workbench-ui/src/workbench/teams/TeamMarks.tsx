import type { TeamHostEntry, TeamLevel } from "@ramulus/core";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { EntityAvatar } from "../../ui/EntityAvatar.tsx";

export function MemberAvatar({ id, name }: { id: string; name: string }) {
  return <EntityAvatar name={name} seed={id} size="lg" className="tm-avatar" />;
}

export function HostMark({ host }: { host: { name: string; hostId: string } }) {
  return (
    <EntityAvatar
      name={host.name}
      seed={host.hostId}
      size="xl"
      avatar={{ kind: "icon", tone: "auto", icon: "server" }}
      className="tm-server"
    />
  );
}

export function Access({ level }: { level: TeamLevel }) {
  const t = useT();
  return (
    <span className="tm-badge" data-level={level}>
      <Icon name={level === "collaborate" ? "pen" : level === "read" ? "read" : "lock"} />
      {t(`team.${level}`)}
    </span>
  );
}

export function SyncStatus({ host }: { host: TeamHostEntry }) {
  const t = useT();
  const pending = !host.confirmed || host.applied < host.revision;
  return (
    <small className="tm-sync" data-pending={pending}>
      <Icon name={pending ? "clock" : "check"} />
      {t(!host.confirmed ? "team.awaiting" : pending ? "team.applying" : "team.applied")}
    </small>
  );
}
