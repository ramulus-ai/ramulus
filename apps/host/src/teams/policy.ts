import { isDeepStrictEqual } from "node:util";
import {
  TEAM_POLICY_SECONDS,
  TEAM_PROTOCOL,
  TEAM_REFRESH_SECONDS,
  type TeamLogin,
  TeamPolicyV1,
  type TeamRegistration,
  type TeamRoute,
  type TeamSession,
  type TeamSharingInput,
  type TeamSharingStatus,
  TeamSync,
  teamSyncPayload,
} from "@ramulus/core";
import { decodeJwt, importJWK, jwtVerify } from "jose";
import { z } from "zod";
import type { createHostIdentity } from "../connections/identity.ts";
import type { Repo } from "../storage/repo.ts";
import { digest, nonce, Proofs, requireTeam, TeamFault } from "./proofs.ts";

export type TeamPrincipal = {
  authorityId: string;
  memberId: string;
  deviceId: string;
  accessId: string;
  enrollmentId: string;
  level: "read" | "collaborate";
};
type Login = z.infer<typeof TeamLogin>;
type Binding = { scope: TeamSharingInput; roots: Record<string, string>; floor: number; policy: string | null };
const storageKey = "team.binding.v1";
function enrollmentKey(reg: TeamRegistration) {
  return digest(JSON.stringify([reg.issuer, reg.signer.x, reg.teamId, reg.hostId, reg.dataEpoch, reg.enrollmentId]));
}
export async function verifyTeamPolicy(
  reg: TeamRegistration,
  signed: string,
  prior: TeamPolicyV1 | null,
  floor: number,
  now = Date.now(),
) {
  const key = await importJWK(reg.signer, "EdDSA");
  const { payload, protectedHeader } = await jwtVerify(signed, key, {
    algorithms: ["EdDSA"],
    typ: "ramulus-team-policy+jwt",
    issuer: reg.issuer,
    audience: reg.hostId,
    currentDate: new Date(now),
  });
  const p = TeamPolicyV1.parse(payload);
  requireTeam(
    protectedHeader.kid === reg.signer.x &&
      p.hostKeyId === digest(reg.publicKey) &&
      p.dataEpoch === reg.dataEpoch &&
      p.teamId === reg.teamId &&
      p.enrollmentId === reg.enrollmentId,
  );
  requireTeam(
    p.exp > p.iat && p.iat * 1000 <= now + 3000 && p.exp - p.iat <= TEAM_POLICY_SECONDS && p.revision >= floor,
  );
  const devices = p.members.flatMap((m) => m.devices);
  requireTeam(
    new Set(p.members.map((m) => m.memberId)).size === p.members.length &&
      new Set(devices.map((d) => d.deviceId)).size === devices.length &&
      new Set(devices.map((d) => d.publicKey.x)).size === devices.length,
  );
  if (prior) {
    requireTeam(prior.status !== "revoked" || p.status === "revoked");
    requireTeam(p.revision >= prior.revision);
    if (p.revision === prior.revision)
      requireTeam(
        isDeepStrictEqual(p.members, prior.members) &&
          prior.status === p.status &&
          p.iat >= prior.iat &&
          p.exp >= prior.exp,
      );
  }
  return p;
}
export type PolicyOptions = {
  repo: Pick<Repo, "getKv" | "setKv" | "deleteKv" | "write">;
  identity: ReturnType<typeof createHostIdentity>;
  name: string;
  workspaces: () => { name: string; id: string; path: string; identity: string }[];
  routes?: () => TeamRoute[];
  ready: () => boolean;
};
export class TeamPolicy {
  private readonly o: PolicyOptions;
  private binding: Binding;
  private policy: TeamPolicyV1 | null = null;
  private loop?: AbortController;
  private expiry?: ReturnType<typeof setTimeout>;
  private closed = false;
  private updating = false;
  private lastClock = Date.now();
  private readonly proofs = new Proofs();
  private readonly challenges = new Map<string, { device: string; end: number }>();
  private readonly sessions = new Map<string, { actor: TeamPrincipal; end: number }>();
  changed: () => void = () => {};
  constructor(options: PolicyOptions) {
    this.o = options;
    const data = options.repo.getKv<Binding>(storageKey);
    this.binding = data ?? {
      scope: { revision: 0, enabled: false, ceiling: "read", workspaceIds: [], registration: null },
      roots: {},
      floor: 0,
      policy: null,
    };
  }
  start() {
    const reg = this.binding.scope.registration;
    if (!reg || this.closed) return;
    const { hostId, dataEpoch, publicKey } = this.o.identity.identity;
    if (reg.hostId !== hostId || reg.dataEpoch !== dataEpoch || reg.publicKey !== publicKey) return;
    // Reconcile with the issuer on every cold boot, including after database restore.
    this.loop = new AbortController();
    void this.watch(reg, this.loop.signal);
  }
  private async watch(reg: TeamRegistration, signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        const result = await this.fetch(reg, "policy", signal, this.policy !== null);
        if (signal.aborted) return;
        await this.apply(reg, result, signal);
      } catch {
        if (signal.aborted) return;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, 5000);
          signal.addEventListener("abort", done, { once: true });
        });
      }
    }
  }
  private async fetch(reg: TeamRegistration, type: "policy" | "confirm" | "leave", signal: AbortSignal, wait = false) {
    const sync = TeamSync.parse({
      type,
      nonce: nonce(),
      time: Date.now(),
      applied: this.policy?.revision ?? 0,
      wait,
      ...(type === "confirm" && reg.routes && { connection: { origin: reg.origin, routes: reg.routes } }),
    });
    const signature = this.o.identity.signRaw(teamSyncPayload(reg.issuer, reg.teamId, reg.enrollmentId, sync));
    const response = await fetch(`${reg.issuer}/v1/enrollments/${reg.teamId}/${reg.enrollmentId}`, {
      method: "POST",
      body: JSON.stringify({ ...sync, signature }),
      headers: { "content-type": "application/json" },
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.any([signal, AbortSignal.timeout(wait ? (TEAM_REFRESH_SECONDS + 15) * 1000 : 10000)]),
    });
    requireTeam(response.ok, 503, "team_unavailable");
    const { policy } = z.object({ policy: z.string().max(2000000) }).parse(await response.json());
    return policy;
  }
  private async apply(reg: TeamRegistration, token: string, signal: AbortSignal) {
    const prior = this.policy;
    // The persisted claims only constrain renewal after a restart or expiry. Access still
    // requires a newly fetched, verified signature and a current expiration.
    const previous = prior ?? (this.binding.policy ? TeamPolicyV1.parse(decodeJwt(this.binding.policy)) : null);
    const policy = await verifyTeamPolicy(reg, token, previous, this.binding.floor);
    if (signal.aborted || this.closed || this.scope.registration?.enrollmentId !== reg.enrollmentId) return;
    if (prior !== this.policy) {
      if (policy.revision < this.binding.floor) return;
      if (this.policy && policy.revision === this.policy.revision) return;
    }
    requireTeam(policy.revision >= this.binding.floor);
    this.install(policy, token);
    if (policy.status === "revoked") this.loop?.abort();
  }
  private install(policy: TeamPolicyV1, token: string) {
    const next = { ...this.binding, floor: policy.revision, policy: token };
    this.o.repo.setKv(storageKey, next);
    this.binding = next;
    const changed = this.policy?.revision !== policy.revision;
    this.policy = policy;
    this.lastClock = Date.now();
    clearTimeout(this.expiry);
    this.expiry = setTimeout(
      () => {
        this.invalidate();
      },
      Math.max(0, policy.exp * 1000 - Date.now()),
    );
    for (const [id, session] of this.sessions)
      if (!this.current(session.actor) || session.end <= Date.now()) this.sessions.delete(id);
    if (changed) this.changed();
  }
  private invalidate() {
    this.policy = null;
    this.sessions.clear();
    this.challenges.clear();
    this.changed();
  }
  private get live() {
    const now = Date.now();
    if (now + 3000 < this.lastClock && this.policy) {
      this.policy = null;
      this.sessions.clear();
      this.challenges.clear();
      queueMicrotask(() => {
        if (!this.closed) this.changed();
      });
    }
    this.lastClock = now;
    return !this.closed &&
      this.binding.scope.enabled &&
      this.policy?.status === "active" &&
      this.policy.exp * 1000 > now
      ? this.policy
      : null;
  }
  get scope() {
    return this.binding.scope;
  }
  get expiresAt() {
    return (this.live?.exp ?? 0) * 1000;
  }
  get members() {
    return this.live?.members.map(({ memberId, name }) => ({ memberId, name })) ?? [];
  }
  get enrollment() {
    const reg = this.scope.registration;
    return reg ? enrollmentKey(reg) : "";
  }
  get roots() {
    return this.binding.roots;
  }
  status(): TeamSharingStatus {
    const { hostId, publicKey, dataEpoch } = this.o.identity.identity;

    return {
      ...this.scope,
      host: { hostId, publicKey, dataEpoch, name: this.o.name },
      ...(this.o.routes && { routes: this.o.routes() }),
      workspaceOptions: this.o.workspaces().map(({ id, name, identity }) => ({
        id,
        name,
        ...(Object.hasOwn(this.roots, id) && this.roots[id] !== identity ? { replacement: digest(identity) } : {}),
      })),
      runner: this.o.ready(),
      applied: this.policy?.revision ?? 0,
      expiresAt: this.expiresAt,
    };
  }
  async configure(input: TeamSharingInput) {
    requireTeam(!this.closed && !this.updating && input.revision === this.scope.revision, 409, "team_conflict");
    this.updating = true;
    try {
      const prev = this.scope.registration;
      const reg = input.registration;
      const workspaceOptions = input.enabled ? this.o.workspaces() : [];
      // Pausing must work even for offline volumes. Keep the last approved roots for the next resume.
      const roots: Record<string, string> = !input.enabled && reg ? { ...this.roots } : {};
      for (const id of input.enabled ? input.workspaceIds : []) {
        const w = workspaceOptions.find((w) => w.id === id);
        requireTeam(w, 404);
        if (Object.hasOwn(this.roots, id) && this.roots[id] !== w.identity)
          requireTeam(input.confirmRoots?.[id] === digest(w.identity), 409, "team_root_changed");
        roots[id] = w.identity;
      }
      requireTeam(!input.enabled || (reg && input.workspaceIds.length > 0), 400);
      requireTeam(!input.enabled || input.ceiling === "read" || this.o.ready(), 409, "team_read_only");
      let signed: string | null = null,
        policy: TeamPolicyV1 | null = null;
      if (reg && prev) requireTeam(isDeepStrictEqual(reg, prev), 409);
      if (reg && !prev) {
        requireTeam(!this.o.repo.getKv(`team.left.${enrollmentKey(reg)}`), 409);
        const { hostId, dataEpoch, publicKey } = this.o.identity.identity;
        requireTeam(reg.hostId === hostId && reg.dataEpoch === dataEpoch && reg.publicKey === publicKey);
        signed = await this.fetch(reg, "confirm", AbortSignal.timeout(12000));
        policy = await verifyTeamPolicy(reg, signed, null, 0);
        requireTeam(policy.status === "active" && !this.closed);
      }
      const { confirmRoots: _, ...scope } = input;
      const next = {
        scope: { ...scope, revision: input.revision + 1 },
        roots,
        floor: reg ? (policy?.revision ?? this.binding.floor) : 0,
        policy: reg ? (signed ?? this.binding.policy) : null,
      };
      this.o.repo.write(() => {
        if (prev && !reg) this.o.repo.setKv(`team.left.${enrollmentKey(prev)}`, true);
        this.o.repo.setKv(storageKey, next);
      });
      this.binding = next;
      this.sessions.clear();
      this.challenges.clear();
      if (!reg) {
        this.loop?.abort();
        clearTimeout(this.expiry);
        this.invalidate();
        if (prev) void this.fetch(prev, "leave", AbortSignal.timeout(10000)).catch(() => {});
      } else if (policy && signed) {
        this.install(policy, signed);
        this.start();
      } else this.changed();
      return this.status();
    } finally {
      this.updating = false;
    }
  }
  private grant(deviceId: string) {
    const policy = this.live;
    const member = policy?.members.find((m) => m.devices.some((d) => d.deviceId === deviceId));
    const device = member?.devices.find((d) => d.deviceId === deviceId);
    const reg = this.scope.registration;
    if (!policy || !member || !device || !reg) return null;
    const { memberId, accessId } = member;
    const authorityId = digest(JSON.stringify([enrollmentKey(reg), memberId, deviceId, accessId, this.scope.revision]));
    const level =
      member.level === "collaborate" && this.scope.ceiling === "collaborate" && this.o.ready() ? "collaborate" : "read";
    const actor: TeamPrincipal = { authorityId, memberId, deviceId, accessId, enrollmentId: reg.enrollmentId, level };
    return { actor, key: device.publicKey };
  }
  current(actor: TeamPrincipal) {
    const fresh = this.grant(actor.deviceId)?.actor;
    return fresh?.authorityId === actor.authorityId && fresh.level === actor.level;
  }
  private match(input: Login) {
    const reg = this.scope.registration;
    requireTeam(
      reg && input.protocol === TEAM_PROTOCOL && reg.teamId === input.teamId && reg.enrollmentId === input.enrollmentId,
      401,
    );
    requireTeam(this.live, 503, "team_policy_expired");
    const grant = this.grant(input.deviceId);
    requireTeam(grant, 403);
    return grant;
  }
  challenge(input: Login) {
    this.match(input);
    for (const [id, item] of this.challenges) if (item.end <= Date.now()) this.challenges.delete(id);
    requireTeam(this.challenges.size < 1024, 429);
    const id = nonce();
    this.challenges.set(id, { device: input.deviceId, end: Date.now() + 30000 });
    return { proof: this.o.identity.prove(input.nonce), nonce: id };
  }
  async login(input: Login, raw: string, proof: string | undefined, url: string): Promise<TeamSession> {
    const { actor, key } = this.match(input);
    const item = this.challenges.get(input.nonce);
    this.challenges.delete(input.nonce);
    requireTeam(item && item.device === actor.deviceId && item.end > Date.now(), 401);
    await this.proofs.check(key, proof, url, { nonce: input.nonce, body: raw });
    requireTeam(this.current(actor), 403);
    const boundKey = `team.device.${actor.authorityId}`;
    if (!this.o.repo.getKv(boundKey)) {
      const reg = this.scope.registration;
      const signal = this.loop?.signal;
      requireTeam(reg && signal, 403);
      await this.apply(reg, await this.fetch(reg, "policy", signal), signal);
      requireTeam(this.current(actor), 403);
      this.o.repo.setKv(boundKey, true);
    }
    for (const [id, s] of this.sessions) if (s.end <= Date.now()) this.sessions.delete(id);
    requireTeam(this.sessions.size < 4096, 429);
    const token = nonce(),
      expiresAt = Math.min(Date.now() + 300000, this.expiresAt);
    this.sessions.set(token, { actor, end: expiresAt });
    return {
      token,
      expiresAt,
      level: actor.level,
      memberId: actor.memberId,
      authorityId: actor.authorityId,
      sharingRevision: this.scope.revision,
    };
  }
  async authenticate(token: string, proof: string | undefined, url: string, raw: string) {
    const session = this.sessions.get(token);
    requireTeam(session && session.end > Date.now(), 401);
    const { actor } = session,
      grant = this.grant(actor.deviceId);
    requireTeam(grant && this.current(actor), 403);
    await this.proofs.check(grant.key, proof, url, { token, body: raw });
    this.check(token, actor);
    return actor;
  }
  check(token: string, actor: TeamPrincipal) {
    const session = this.sessions.get(token);
    if (!session || session.end <= Date.now() || !this.current(actor)) throw new TeamFault(401);
  }
  close() {
    this.closed = true;
    this.loop?.abort();
    clearTimeout(this.expiry);
    this.invalidate();
  }
}
