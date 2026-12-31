import { type HostRoute, TEAM_ENDPOINT, TeamLogin, TeamRead, TeamRoute } from "@ramulus/core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import type { createHostIdentity } from "../connections/identity.ts";
import type { Repo } from "../storage/repo.ts";
import { TeamConversations } from "./conversations.ts";
import { teamFiles, teamSpaces } from "./files.ts";
import { TeamPolicy } from "./policy.ts";
import { requireTeam, TeamFault } from "./proofs.ts";
import { socketRunner, type TeamRunner } from "./runner.ts";

export function teamHost(o: {
  repo: Repo;
  identity: ReturnType<typeof createHostIdentity>;
  config: { hostName: string; dataDir: string; personalDir: string };
  socket: string | undefined;
  runner?: TeamRunner | undefined;
  routes?: () => readonly HostRoute[];
}) {
  const runner = o.runner ?? socketRunner(o.socket, (data) => o.identity.signRaw(data));
  const opts = {
    repo: o.repo,
    identity: o.identity,
    name: o.config.hostName,
    ready: () => runner.ready(),
    routes: () =>
      (o.routes?.() ?? []).flatMap((route) => {
        const parsed = TeamRoute.safeParse(route);
        return parsed.success ? [parsed.data] : [];
      }),
    workspaces: () => teamSpaces(o.repo, o.identity.identity.hostId, o.config.dataDir, o.config.personalDir),
  };
  const policy = new TeamPolicy(opts);
  const chats = new TeamConversations(opts, policy, runner);
  policy.changed = () => chats.reconcile();
  if (policy.scope.registration) chats.reconcile();
  policy.start();
  return {
    policy,
    chats,
    close() {
      chats.close();
      policy.close();
    },
  };
}
export type TeamHost = ReturnType<typeof teamHost>;
export function teamRoutes(team: TeamHost) {
  const app = new Hono();
  const { policy, chats } = team;
  const endpoint = "/:action{challenge|session|request}";
  app.use(
    endpoint,
    cors({ origin: "*", allowHeaders: ["Authorization", "Content-Type", "DPoP"], allowMethods: ["POST", "OPTIONS"] }),
  );
  app.use(endpoint, bodyLimit({ maxSize: 196608 }));
  app.onError((e, c) => {
    if (e instanceof TeamFault) return c.json({ code: e.message }, e.status);
    if (e instanceof SyntaxError || e instanceof z.ZodError) return c.json({ code: "invalid" }, 400);
    return c.json({ code: "team_unavailable" }, 503);
  });
  app.post(endpoint, async (c) => {
    c.header("cache-control", "no-store");
    const action = c.req.param("action");
    const reg = policy.scope.registration;
    requireTeam(reg && policy.scope.enabled, 404);
    const url = `${reg.origin + TEAM_ENDPOINT}/${action}`;
    const proof = c.req.header("DPoP");
    const raw = await c.req.text();
    const data = JSON.parse(raw);
    if (action === "challenge" || action === "session") {
      requireTeam(!c.req.header("Authorization"), 401);
      const input = TeamLogin.parse(data);
      if (action === "challenge") return c.json(policy.challenge(input));
      return c.json(await policy.login(input, raw, proof, url));
    }
    requireTeam(action === "request", 404);
    const token = c.req.header("Authorization")?.match(/^DPoP ([\w-]{43})$/)?.[1];
    requireTeam(token, 401);
    const actor = await policy.authenticate(token, proof, url, raw);
    const op = TeamRead.parse(data);
    switch (op.type) {
      case "command":
        return c.json(chats.execute(actor, op.commandId, op.command));
      case "receipt":
        return c.json(chats.receipt(actor, op.commandId));
      case "snapshot": {
        const view = await chats.snapshot(actor, op.after, c.req.raw.signal);
        policy.check(token, actor);
        return c.json(view);
      }
      case "files": {
        const root = chats.root(op.workspaceId);
        const files = await teamFiles(root, op.path);
        policy.check(token, actor);
        requireTeam(root === chats.root(op.workspaceId), 404);
        return c.json(files);
      }
    }
  });
  return app;
}
