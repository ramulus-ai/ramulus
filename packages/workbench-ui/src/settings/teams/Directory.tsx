import type { TeamChange, TeamDirectory, TeamHostEntry, TeamMember } from "@ramulus/core";
import { formatNumber } from "@ramulus/i18n/runtime";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import type { MenuItem } from "../../ui/overlays.tsx";
import { Access, HostMark, MemberAvatar, SyncStatus } from "../../workbench/teams/TeamMarks.tsx";
import { Row, SetSection } from "../controls.tsx";
import { Invitations } from "./Invitations.tsx";
import type { Run } from "./TeamsPage.tsx";

export interface DirectoryProps {
  team: TeamDirectory;
  run: Run;
  update: (change: TeamChange) => Promise<unknown>;
}

function MemberActions({ team, run, update, member }: DirectoryProps & { member: TeamMember }) {
  const t = useT(),
    shell = useShell();
  const admin = team.me.role === "admin";
  const self = team.me.memberId === member.memberId;
  if (!admin && !self) return null;
  const { memberId, name } = member;
  const lastAdmin = admin && self && !team.members.some((m) => m.role === "admin" && m.memberId !== memberId);

  const role = member.role === "admin" ? "member" : "admin";
  const action = t(role === "admin" ? "team.promote" : "team.demote");
  const remove = t(self ? "team.leaveTeam" : "team.remove");
  const label = t("team.actions", { name });
  const confirm = (title: string, body: string, change: TeamChange) =>
    run(async () => {
      if (await shell.overlays.confirm({ title, body, ok: title, danger: true })) await update(change);
    });
  const open = (anchor: HTMLElement) => {
    const items: MenuItem[] = [{ group: lastAdmin ? t("team.last") : name }];
    if (admin)
      items.push(
        {
          icon: role === "admin" ? "shield" : "user",
          label: action,
          disabled: lastAdmin,
          run: () =>
            confirm(action, t("team.roleBody", { name, role: t(`team.${role}`) }), { type: "role", role, memberId }),
        },
        { sep: true },
      );
    items.push({
      label: remove,
      icon: self ? "arrowR" : "trash",
      disabled: lastAdmin,
      danger: true,
      run: () =>
        confirm(remove, self ? t("team.leaveTeamBody", { name: team.name }) : t("team.removeBody", { name }), {
          type: "remove",
          memberId,
        }),
    });
    shell.overlays.menu(anchor, items, { align: "end", toggle: true });
  };
  return (
    <button
      type="button"
      className="ibtn"
      aria-label={label}
      data-tip={label}
      aria-haspopup="menu"
      onClick={(e) => open(e.currentTarget)}
    >
      <Icon name="more" />
    </button>
  );
}

function HostHeading({
  host,
  hosts,
  pick,
}: {
  host: TeamHostEntry;
  hosts: TeamHostEntry[];
  pick?: (id: string) => void;
}) {
  const t = useT(),
    shell = useShell();
  const name = (
    <>
      <HostMark host={host} />
      <span className="ell">{host.name}</span>
    </>
  );
  const duplicate = hosts.some((h) => h.name === host.name && h.enrollmentId !== host.enrollmentId);
  return (
    <div className="tm-column" title={`${host.name} · ${host.origin}`}>
      {pick && hosts.length > 1 ? (
        <button
          type="button"
          className="btn ghost tm-picker"
          aria-haspopup="menu"
          aria-label={`${t("team.hosts")} · ${host.name}`}
          onClick={(e) =>
            shell.overlays.menu(
              e.currentTarget,
              hosts.map((h) => ({
                label: h.name,
                sub: h.origin,
                mark: <HostMark host={h} />,
                checked: h === host,
                run: () => pick(h.enrollmentId),
              })),
              { align: "start", toggle: true },
            )
          }
        >
          {name}
          <Icon name="down" cls="sm" />
        </button>
      ) : (
        <strong>{name}</strong>
      )}
      {duplicate && <small className="tm-origin">{host.origin}</small>}
      <SyncStatus host={host} />
    </div>
  );
}

const grantOptions = [
  { value: "collaborate", icon: "pen", detail: "team.collaborateDetails" },
  { value: "read", icon: "read", detail: "team.readDetails" },
  { value: "none", icon: "lock", detail: "team.noAccessDetails" },
] as const;

function Grant({ team, member, host, run, update }: DirectoryProps & { member: TeamMember; host: TeamHostEntry }) {
  const t = useT(),
    shell = useShell();
  const { memberId } = member,
    { enrollmentId } = host;
  const level = team.access.find((g) => g.memberId === memberId && g.enrollmentId === enrollmentId)?.level ?? "none";
  const title = `${member.name} · ${host.name}`;
  return (
    <button
      className="btn sm tm-grant"
      type="button"
      data-level={level}
      disabled={!host.confirmed}
      aria-haspopup="menu"
      aria-label={`${title} · ${t(`team.${level}`)} · ${host.origin}`}
      onClick={(e) =>
        shell.overlays.menu(
          e.currentTarget,
          [
            { group: title },
            ...grantOptions.map(({ value, icon, detail }) => ({
              label: t(`team.${value}`),
              sub: t(detail),
              icon,
              checked: value === level,
              run: () => {
                if (value !== level) run(() => update({ type: "grant", memberId, enrollmentId, level: value }));
              },
            })),
          ],
          { align: "end", toggle: true },
        )
      }
    >
      {t(`team.${level}`)}
      <Icon name="down" cls="xs" />
    </button>
  );
}

export function Directory(
  props: DirectoryProps & {
    account: string;
    pickedHost: string;
    onPickHost: (id: string) => void;
  },
) {
  const { team } = props;
  const t = useT(),
    locale = useLocale();
  const currentHost = team.hosts.find((h) => h.enrollmentId === props.pickedHost) ?? team.hosts[0];
  const admin = team.me.role === "admin";
  // Keep a single Host in focus on small screens or when the directory exceeds three columns.
  const focused = team.hosts.length > 3;
  const columns = focused && currentHost ? [currentHost] : team.hosts;
  if (!admin)
    return (
      <>
        <SetSection title={t("team.myAccess")}>
          {team.hosts.length === 0 && <Row title={t("team.empty")} sub={t("team.hostHint")} />}
          {team.hosts.map((host) => (
            <Row key={host.enrollmentId} leading={<HostMark host={host} />} title={host.name} sub={host.origin}>
              <div className="tm-access">
                <Access level={host.level} />
                <SyncStatus host={host} />
              </div>
            </Row>
          ))}
        </SetSection>
        <SetSection
          title={
            <>
              {t("team.members")} <span className="tm-count">{formatNumber(team.members.length, locale)}</span>
            </>
          }
        >
          {team.members.map((member) => (
            <Row
              key={member.memberId}
              leading={<MemberAvatar id={member.memberId} name={member.name} />}
              title={member.memberId === team.me.memberId ? t("team.self", { name: member.name }) : member.name}
              sub={t(`team.${member.role}`)}
            >
              {member.memberId === team.me.memberId && <MemberActions {...props} member={member} />}
            </Row>
          ))}
        </SetSection>
      </>
    );
  return (
    <section className="set-group tm-directory" data-focused={focused}>
      <Invitations {...props} />
      {currentHost && (
        <div className="tm-host-filter">
          <HostHeading host={currentHost} hosts={team.hosts} pick={props.onPickHost} />
        </div>
      )}
      <div className="tm-scroll">
        <table className="tm-table" aria-label={t("team.controls")}>
          <thead>
            <tr>
              <th scope="col">{t("team.member")}</th>
              {columns.map((host) => (
                <th key={host.enrollmentId} scope="col">
                  <HostHeading host={host} hosts={team.hosts} />
                </th>
              ))}
              <th aria-label={t("team.manage")} scope="col" />
            </tr>
          </thead>
          <tbody>
            {team.members.map((member) => (
              <tr key={member.memberId}>
                <th scope="row">
                  <div className="tm-member">
                    <MemberAvatar id={member.memberId} name={member.name} />
                    <div className="tm-summary">
                      <strong>
                        {member.memberId === team.me.memberId ? t("team.self", { name: member.name }) : member.name}
                      </strong>
                      <small>{t(`team.${member.role}`)}</small>
                    </div>
                  </div>
                </th>
                {columns.map((host) => (
                  <td key={host.enrollmentId} data-picked={currentHost === host}>
                    <Grant {...props} host={host} member={member} />
                  </td>
                ))}
                <td className="tm-actions">
                  <MemberActions {...props} member={member} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function Inventory({ team, run, update }: DirectoryProps) {
  const t = useT(),
    shell = useShell(),
    locale = useLocale();
  const admin = team.me.role === "admin";
  const count = team.devices.length + (admin ? team.hosts.length : 0);
  if (!count) return null;
  const remove = (name: string, change: TeamChange) => (
    <button
      type="button"
      className="btn sm ghost danger"
      aria-label={t("team.revoke", { name })}
      onClick={() =>
        run(async () => {
          if (
            await shell.overlays.confirm({
              title: t("team.remove"),
              body: t("team.removeBody", { name }),
              ok: t("team.remove"),
              danger: true,
            })
          )
            await update(change);
        })
      }
    >
      {t("team.remove")}
    </button>
  );
  return (
    <Disclosure
      variant="section"
      className="set-disc-in-group"
      summary={t(admin ? "team.inventory" : "team.devices")}
      trailing={formatNumber(count, locale)}
    >
      {admin &&
        team.hosts.map((h) => (
          <Row
            key={h.enrollmentId}
            leading={<HostMark host={h} />}
            title={
              <span className="rt-title">
                {h.name}
                <SyncStatus host={h} />
              </span>
            }
            sub={h.origin}
          >
            {remove(h.name, { type: "removeHost", enrollmentId: h.enrollmentId })}
          </Row>
        ))}
      {team.devices.map((d) => {
        const member = team.members.find((m) => m.memberId === d.memberId);
        const name =
          member?.memberId === team.me.memberId
            ? t("team.self", { name: team.me.name })
            : (member?.name ?? t("team.former"));
        return (
          <Row
            key={d.deviceId}
            leading={<MemberAvatar id={d.memberId} name={member?.name ?? name} />}
            title={name}
            sub={
              <span className="tm-device-info">
                <Icon name="monitor" cls="xs" />
                {d.name} · {d.deviceId.slice(0, 8)}
              </span>
            }
          >
            {remove(`${name} · ${d.name} · ${d.deviceId.slice(0, 8)}`, { type: "revokeDevice", deviceId: d.deviceId })}
          </Row>
        );
      })}
    </Disclosure>
  );
}
