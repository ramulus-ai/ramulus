import type { TeamHostEntry, TeamLevel } from "@ramulus/core";
import { useT } from "../../i18n.tsx";
import { ConversationMark, Icon } from "../../icons.tsx";
import { EntityAvatar } from "../../ui/EntityAvatar.tsx";
import type { SharedConversation } from "./navigation.ts";

export function CreatorMark({ row, state }: { row: SharedConversation; state: string }) {
  return (
    <ConversationMark agent={row} label={row.author} stateLabel={state}>
      <EntityAvatar name={row.author} seed={row.authorId} size="xs" />
    </ConversationMark>
  );
}

export function MemberAvatar({ id, name }: { id: string; name: string }) {
  return <EntityAvatar name={name} seed={id} size="lg" className="tm-avatar" />;
}

export function HostMark({ host, size = "xl" }: { host: { name: string; hostId: string }; size?: "xs" | "md" | "xl" }) {
  return (
    <EntityAvatar
      name={host.name}
      seed={host.hostId}
      size={size}
      avatar={{ kind: "icon", tone: "auto", icon: "server" }}
      className={size === "xl" ? "tm-server" : ""}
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
