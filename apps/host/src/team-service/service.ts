import { createPublicKey, type KeyObject, randomUUID, verify } from "node:crypto";
import {
  TEAM_POLICY_SECONDS,
  TEAM_PROTOCOL,
  TEAM_REFRESH_SECONDS,
  TeamId,
  TeamKey,
  TeamName,
  TeamOrigin,
  type TeamPolicyV1,
  TeamSync,
  TeamUpdate,
  teamSyncPayload,
} from "@ramulus/core";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { SignJWT } from "jose";
import { z } from "zod";
import { digest, nonce, Proofs, requireTeam, TeamFault } from "../teams/proofs.ts";
import { changeTeam, lookup, member, project, type TeamState } from "./directory.ts";

type Account = { account: string; name: string };
export type TeamAuthentication = (token: string) => Promise<Account | null>;
const SignedSync = TeamSync.extend({ signature: z.string().max(128) });
const Create = z.strictObject({ name: TeamName, commandId: TeamId });
const Accept = z.strictObject({ id: TeamId, commandId: TeamId });

export function teamService(db: Database.Database, origin: string, key: KeyObject, authenticate?: TeamAuthentication) {
  const issuer = TeamOrigin.parse(origin);
  const signer = TeamKey.parse(createPublicKey(key).export({ format: "jwk" }));
  const proofs = new Proofs();
  db.pragma("journal_mode = WAL");
  db.exec(`
 CREATE TABLE IF NOT EXISTS accounts (account TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT UNIQUE NOT NULL);
 CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS changes (actor TEXT, command TEXT, team TEXT, hash TEXT, kind TEXT, details TEXT, time INTEGER, PRIMARY KEY(actor,command));
 `);
  const load = (id: string) => {
    const row = db.prepare("SELECT data FROM teams WHERE id=?").get(id) as { data: string } | undefined;
    requireTeam(row, 404);
    return JSON.parse(row.data) as TeamState;
  };
  const save = (team: TeamState) =>
    db.prepare("INSERT OR REPLACE INTO teams VALUES(?,?)").run(team.teamId, JSON.stringify(team));
  function provision(account: string, name: string) {
    const token = nonce();
    db.prepare("INSERT INTO accounts VALUES(?,?,?)").run(TeamName.parse(account), TeamName.parse(name), digest(token));
    return token;
  }
  function rotate(account: string) {
    const token = nonce();
    requireTeam(
      db.prepare("UPDATE accounts SET digest=? WHERE account=?").run(digest(token), TeamName.parse(account)).changes ===
        1,
      404,
    );
    return token;
  }
  const signals = new Map<string, Set<() => void>>();
  function notify(id: string) {
    for (const wake of signals.get(id) ?? []) wake();
  }
  const wait = (id: string, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const pending = signals.get(id) ?? new Set<() => void>();
      requireTeam(pending.size < 1000, 429);
      const done = () => {
        clearTimeout(timer);
        pending.delete(done);
        if (!pending.size) signals.delete(id);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, TEAM_REFRESH_SECONDS * 1000);
      pending.add(done);
      signals.set(id, pending);
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  const app = new Hono<{ Variables: { actor: Account; token: string } }>();
  app.use(
    "*",
    cors({
      origin: "*",
      allowHeaders: ["Authorization", "Content-Type", "DPoP"],
      allowMethods: ["GET", "POST", "OPTIONS"],
    }),
  );
  app.use("*", bodyLimit({ maxSize: 32768 }));
  app.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    await next();
  });
  app.onError((err, c) => {
    if (err instanceof TeamFault) return c.json({ code: err.message }, err.status);
    if (err instanceof z.ZodError || err instanceof SyntaxError) return c.json({ code: "invalid" }, 400);
    return c.json({ code: "team_unavailable" }, 503);
  });
  // Machine requests never carry a member or operator credential.
  app.post("/v1/enrollments/:team/:id", async (c) => {
    const teamId = TeamId.parse(c.req.param("team")),
      id = TeamId.parse(c.req.param("id"));
    const { signature, ...sync } = SignedSync.parse(await c.req.json());
    const team = load(teamId),
      host = team.hosts.find((h) => h.enrollmentId === id);
    requireTeam(host, 404);
    requireTeam(Math.abs(Date.now() - sync.time) < 60000, 401);
    const pub = createPublicKey({ key: Buffer.from(host.publicKey, "base64url"), type: "spki", format: "der" });
    requireTeam(
      pub.asymmetricKeyType === "ed25519" &&
        verify(null, teamSyncPayload(issuer, teamId, id, sync), pub, Buffer.from(signature, "base64url")),
      401,
    );
    proofs.consume(`${id}.${sync.nonce}`, Date.now() + 125000);
    if (!host.confirmed) {
      requireTeam(sync.type === "confirm" && host.until > Date.now() && !host.revoked, 403);
      if (sync.connection) {
        requireTeam(!host.origin || host.origin === sync.connection.origin, 409);
        Object.assign(host, sync.connection);
      }
      requireTeam(host.origin, 409);
      host.confirmed = true;
      team.revision++;
      save(team);
      notify(teamId);
    }
    if (sync.type === "leave" && !host.revoked) {
      host.revoked = true;
      host.revision++;
      team.revision++;
      team.grants = team.grants.filter((g) => g.enrollmentId !== id);
      save(team);
      notify(teamId);
    }
    if (sync.applied > host.applied && sync.applied <= host.revision) {
      host.applied = sync.applied;
      save(team);
    }
    if (sync.wait && sync.applied === host.revision && !host.revoked) await wait(teamId, c.req.raw.signal);
    const current = load(teamId),
      entry = current.hosts.find((h) => h.enrollmentId === id);
    requireTeam(entry, 404);
    const iat = Math.floor(Date.now() / 1000);
    const policy: TeamPolicyV1 = {
      protocol: TEAM_PROTOCOL,
      iss: issuer,
      aud: entry.hostId,
      teamId,
      enrollmentId: id,
      hostKeyId: digest(entry.publicKey),
      dataEpoch: entry.dataEpoch,
      revision: entry.revision,
      status: entry.revoked ? "revoked" : "active",
      iat,
      exp: iat + TEAM_POLICY_SECONDS,
      members: entry.revoked
        ? []
        : current.grants
            .filter((g) => g.enrollmentId === id)
            .map((g) => {
              const member = current.members.find((m) => m.memberId === g.memberId);
              requireTeam(member, 503);
              return {
                memberId: g.memberId,
                name: member.name,
                level: g.level,
                accessId: g.accessId,
                devices: current.devices
                  .filter((d) => d.memberId === g.memberId)
                  .map(({ deviceId, publicKey }) => ({ deviceId, publicKey })),
              };
            }),
    };
    return c.json({
      policy: await new SignJWT(policy)
        .setProtectedHeader({ alg: "EdDSA", typ: "ramulus-team-policy+jwt", kid: signer.x })
        .sign(key),
    });
  });
  app.use("/v1/*", async (c, next) => {
    const token = c.req.header("Authorization")?.match(/^Bearer ([^\s]{20,8192})$/)?.[1];
    requireTeam(token, 401);
    const actor = authenticate
      ? await authenticate(token)
      : (db.prepare("SELECT account,name FROM accounts WHERE digest=?").get(digest(token)) as Account | undefined);
    requireTeam(actor, 401);
    c.set("actor", actor);
    c.set("token", token);
    await next();
  });
  app.get("/v1/teams", (c) => {
    const { account } = c.get("actor");
    const rows = db
      .prepare(
        "SELECT id AS teamId,json_extract(data,'$.name') AS name FROM teams WHERE EXISTS(SELECT 1 FROM json_each(teams.data,'$.members') WHERE json_extract(value,'$.account')=?)",
      )
      .all(account);
    return c.json({ account, teams: rows });
  });
  app.get("/v1/teams/:id", (c) => {
    const t = load(TeamId.parse(c.req.param("id")));
    return c.json(project(t, lookup(t, c.get("actor").account)));
  });
  function commit(
    actor: Account,
    command: string,
    hash: string,
    op: () => { team: TeamState; kind: string; details?: unknown },
  ) {
    const id = db
      .transaction(() => {
        const hit = db
          .prepare("SELECT team,hash FROM changes WHERE actor=? AND command=?")
          .get(actor.account, command) as { team: string; hash: string } | undefined;
        if (hit) {
          requireTeam(hit.hash === hash, 409);
          return hit.team;
        }
        const { team, kind, details } = op();
        team.revision++;
        save(team);
        db.prepare("INSERT INTO changes VALUES(?,?,?,?,?,?,?)").run(
          actor.account,
          command,
          team.teamId,
          hash,
          kind,
          JSON.stringify({ revision: team.revision, details }),
          Date.now(),
        );
        return team.teamId;
      })
      .immediate();
    notify(id);
    return { teamId: id };
  }
  app.post("/v1/teams", async (c) => {
    const actor = c.get("actor"),
      body = Create.parse(await c.req.json());
    return c.json(
      commit(actor, body.commandId, digest(JSON.stringify(body)), () => ({
        kind: "create",
        team: {
          name: body.name,
          teamId: randomUUID(),
          revision: 0,
          closed: false,
          members: [member(actor.account, actor.name, "admin")],
          hosts: [],
          grants: [],
          devices: [],
          invites: [],
        },
      })),
    );
  });
  app.post("/v1/teams/:id/accept", async (c) => {
    const actor = c.get("actor"),
      id = TeamId.parse(c.req.param("id")),
      body = Accept.parse(await c.req.json());
    return c.json(
      commit(actor, body.commandId, digest(JSON.stringify([id, body])), () => {
        const team = load(id);
        const invite = team.invites.find(
          (i) => i.id === body.id && i.account === actor.account && i.expiresAt > Date.now(),
        );
        requireTeam(invite && !team.closed && !team.members.some((m) => m.account === actor.account), 403);
        team.invites = team.invites.filter((i) => i !== invite);
        team.members.push(member(actor.account, actor.name, "member"));
        return { team, kind: "accept" };
      }),
    );
  });
  app.post("/v1/teams/:id", async (c) => {
    const actor = c.get("actor"),
      id = TeamId.parse(c.req.param("id")),
      raw = await c.req.text();
    const { change, revision, commandId } = TeamUpdate.parse(JSON.parse(raw));
    if (change.type === "device")
      await proofs.check(change.publicKey, c.req.header("DPoP"), issuer + c.req.path, {
        token: c.get("token"),
        body: raw,
      });
    return c.json(
      commit(actor, commandId, digest(JSON.stringify([id, change, revision])), () => {
        const team = load(id),
          me = lookup(team, actor.account);
        requireTeam(team.revision === revision, 409, "team_conflict");
        const previous =
          change.type === "grant"
            ? (team.grants.find((g) => g.memberId === change.memberId && g.enrollmentId === change.enrollmentId)
                ?.level ?? "none")
            : undefined;
        changeTeam(team, me, change, issuer, signer);
        const details =
          change.type === "grant"
            ? { ...change, previous }
            : change.type === "enroll" || change.type === "requestHost"
              ? { hostId: change.host.hostId }
              : "memberId" in change
                ? { memberId: change.memberId }
                : "deviceId" in change
                  ? { deviceId: change.deviceId }
                  : "enrollmentId" in change
                    ? { enrollmentId: change.enrollmentId }
                    : undefined;
        return { team, kind: change.type, details };
      }),
    );
  });
  return {
    app,
    provision,
    rotate,
    close: () => {
      for (const id of signals.keys()) notify(id);
    },
  };
}
