import { type HostRoute, TeamRoute } from "@ramulus/core";
import type { createHostIdentity } from "../connections/identity.ts";
import type { AttachmentStore } from "../storage/attachments.ts";
import type { Repo } from "../storage/repo.ts";
import { TeamConversations } from "./conversations.ts";
import { TeamPolicy } from "./policy.ts";
import { socketRunner, type TeamRunner } from "./runner.ts";
import { teamSpaces } from "./workspaces.ts";

export function teamHost(o: {
  repo: Repo;
  attachments: AttachmentStore;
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
  const chats = new TeamConversations(opts, policy, runner, o.attachments);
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
