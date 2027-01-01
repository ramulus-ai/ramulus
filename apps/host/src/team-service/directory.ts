import { randomUUID } from "node:crypto";
import {
  TEAM_PROTOCOL,
  type TeamChange,
  type TeamDevice,
  type TeamDirectory,
  TeamHostRequest,
  type TeamKey,
  type TeamLevel,
  type TeamMember,
  type TeamRegistration,
} from "@ramulus/core";
import { nonce, requireTeam } from "../teams/proofs.ts";
export type Member = TeamMember & { account: string };
export type Enrollment = Omit<TeamRegistration, "origin"> & {
  origin?: string;
  confirmed: boolean;
  until: number;
  applied: number;
  revision: number;
  revoked: boolean;
};
export type TeamState = {
  teamId: string;
  name: string;
  revision: number;
  members: Member[];
  hosts: Enrollment[];
  devices: TeamDevice[];
  grants: { memberId: string; enrollmentId: string; accessId: string; level: Exclude<TeamLevel, "none"> }[];
  invites: TeamDirectory["invites"];
  closed: boolean;
};
export function member(account: string, name: string, role: TeamMember["role"]): Member {
  return { account, name, role, memberId: randomUUID() };
}
export function lookup(team: TeamState, account: string) {
  const actor = team.members.find((m) => m.account === account);
  requireTeam(actor && !team.closed, 404);
  return actor;
}
export function project(team: TeamState, actor: Member): TeamDirectory {
  const admin = actor.role === "admin";
  const publicMember = ({ memberId, name, role }: Member) => ({ memberId, name, role });
  const access = team.grants
    .filter((g) => admin || g.memberId === actor.memberId)
    .map(({ memberId, enrollmentId, level }) => ({ memberId, enrollmentId, level }));
  const requests: TeamHostRequest[] = [];
  const hosts = team.hosts.flatMap((h) => {
    if (h.revoked || (!h.confirmed && h.until <= Date.now())) return [];
    if (!h.origin) {
      if (admin) requests.push(TeamHostRequest.parse({ ...h, expiresAt: h.until }));
      return [];
    }
    const level: TeamLevel =
      access.find((g) => g.memberId === actor.memberId && g.enrollmentId === h.enrollmentId)?.level ?? "none";
    if (!admin && (!h.confirmed || level === "none")) return [];
    const { until: _, revoked: __, ...entry } = h;
    return [{ ...entry, origin: h.origin, level } as const];
  });
  return {
    protocol: TEAM_PROTOCOL,
    teamId: team.teamId,
    name: team.name,
    revision: team.revision,
    me: publicMember(actor),
    members: team.members.map(publicMember),
    hosts,
    ...(requests.length ? { requests } : {}),
    access,
    devices: team.devices.filter((d) => admin || d.memberId === actor.memberId),
    invites: admin ? team.invites.filter((i) => i.expiresAt > Date.now()) : [],
  };
}
export function changeTeam(team: TeamState, actor: Member, change: TeamChange, issuer: string, signer: TeamKey) {
  const admin = actor.role === "admin";
  if (
    change.type !== "device" &&
    change.type !== "revokeDevice" &&
    !(change.type === "remove" && change.memberId === actor.memberId)
  )
    requireTeam(admin);
  const touch = (id: string) => {
    for (const h of team.hosts)
      if (team.grants.some((g) => g.enrollmentId === h.enrollmentId && g.memberId === id)) h.revision++;
  };
  const find = (id: string) => {
    const m = team.members.find((m) => m.memberId === id);
    requireTeam(m, 404);
    return m;
  };
  team.invites = team.invites.filter((i) => i.expiresAt > Date.now());
  switch (change.type) {
    case "invite": {
      requireTeam(!team.members.some((m) => m.account === change.account), 409);
      team.invites = team.invites.filter((i) => i.account !== change.account);
      team.invites.push({ id: nonce(), account: change.account, expiresAt: Date.now() + 86400000 });
      break;
    }
    case "cancelInvite":
      team.invites = team.invites.filter((i) => i.id !== change.id);
      break;
    case "requestHost":
    case "enroll": {
      const host = change.host;
      requireTeam(
        !team.hosts.some((h) => !h.revoked && h.hostId === host.hostId && (h.confirmed || h.until > Date.now())),
        409,
      );
      team.hosts.push({
        ...host,
        issuer,
        signer,
        teamId: team.teamId,
        teamName: team.name,
        enrollmentId: randomUUID(),
        confirmed: false,
        until: Date.now() + 600000,
        applied: 0,
        revision: 1,
        revoked: false,
      });
      break;
    }
    case "removeHost": {
      const host = team.hosts.find((h) => h.enrollmentId === change.enrollmentId && !h.revoked);
      requireTeam(host, 404);
      host.revoked = true;
      host.revision++;
      team.grants = team.grants.filter((g) => g.enrollmentId !== host.enrollmentId);
      break;
    }
    case "grant": {
      const { memberId, enrollmentId, level } = change;
      find(memberId);
      const host = team.hosts.find((h) => h.enrollmentId === enrollmentId && h.confirmed && !h.revoked);
      requireTeam(host, 404);
      const prev = team.grants.find((g) => g.enrollmentId === enrollmentId && g.memberId === memberId);
      if ((prev?.level ?? "none") === level) break;
      team.grants = team.grants.filter((g) => g !== prev);
      if (level !== "none") team.grants.push({ memberId, enrollmentId, level, accessId: randomUUID() });
      host.revision++;
      break;
    }
    case "role":
      find(change.memberId).role = change.role;
      break;
    case "remove": {
      const target = find(change.memberId);
      touch(target.memberId);
      team.members = team.members.filter((m) => m !== target);
      team.grants = team.grants.filter((g) => g.memberId !== target.memberId);
      team.devices = team.devices.filter((d) => d.memberId !== target.memberId);
      break;
    }
    case "device": {
      requireTeam(!team.devices.some((d) => d.publicKey.x === change.publicKey.x), 409);
      requireTeam(team.devices.filter((d) => d.memberId === actor.memberId).length < 32, 409);
      team.devices.push({
        deviceId: randomUUID(),
        name: change.name,
        memberId: actor.memberId,
        publicKey: change.publicKey,
      });
      touch(actor.memberId);
      break;
    }
    case "revokeDevice": {
      const device = team.devices.find((d) => d.deviceId === change.deviceId);
      requireTeam(device, 404);
      requireTeam(admin || device.memberId === actor.memberId);
      team.devices = team.devices.filter((d) => d !== device);
      touch(device.memberId);
      break;
    }
    case "dissolve": {
      for (const h of team.hosts) {
        h.revoked = true;
        h.revision++;
      }
      team.invites = [];
      team.grants = [];
      team.devices = [];
      team.members = [];
      team.closed = true;
      break;
    }
  }
  requireTeam(team.closed || team.members.some((m) => m.role === "admin"), 409, "team_last_admin");
}
