/** Real, disposable Host for the shaped download trials. Loaded only inside
 * the isolated child, with no discovery, user settings or installed Agents. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { executeCommand } from "../apps/host/src/application/commands.ts";
import { startConfiguredRelay } from "../apps/host/src/connections/relay-runtime.ts";
import { createHost } from "../apps/host/src/host.ts";
import { createApp } from "../apps/host/src/server.ts";
import { createControlledAdapter, fullCaps } from "../apps/host/src/testing/controlled-adapter.ts";
import type { WorkspaceConfig, WorkspaceReady } from "./relay-outlet-fixture.ts";

export function createWorkspaceFixture() {
  const home = process.cwd();
  assert(process.send && process.connected && process.env.HOME === home);
  const env = { HOME: home, PATH: process.env.PATH, RAMULUS_HOME: home, RAMULUS_SPACES_DIR: join(home, "spaces") };
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Shared outlet",
    },
    { adapters: [createControlledAdapter("codex", fullCaps)], probeOnStart: false, nativeSyncHome: home, env },
  );
  let registration: Awaited<ReturnType<typeof startConfiguredRelay>>;
  const stats = { queries: 0, fileResponses: 0, grantResponses: 0, bodyBytes: 0 };
  return {
    id: host.hostId,
    async start(
      config: WorkspaceConfig,
    ): Promise<{ connector: NonNullable<Awaited<ReturnType<typeof startConfiguredRelay>>>; ready: WorkspaceReady }> {
      assert(config.hostId === host.hostId && !registration);
      const dir = join(home, "files");
      const projectId = (
        await executeCommand(host, { type: "project.create", commandId: "make-project", name: "Test" })
      ).result?.projectId;
      assert(projectId);
      const workspaceId = (
        await executeCommand(host, {
          type: "workspace.add",
          commandId: "add-folder",
          projectId,
          name: "Test",
          path: dir,
        })
      ).result?.workspaceId;
      assert(workspaceId);
      const app = createApp(host, { relay: true });
      registration = await startConfiguredRelay(
        host,
        {
          ...env,
          RAMULUS_RELAY_URL: config.relayUrl,
          RAMULUS_RELAY_REGISTRATION_TOKEN: config.registrationToken,
          RAMULUS_RELAY_ACCESS_TOKEN: config.accessToken,
          RAMULUS_RELAY_EGRESS: config.mode,
          RAMULUS_RUST_RELAY_MUX: "0",
        },
        async (request, relayPeer) => {
          stats.queries++;
          const response = await app.fetch(request, { relayPeer });
          const path = new URL(request.url).pathname;
          if (request.method === "GET" && response.status === 200) {
            if (path === `/api/workspaces/${workspaceId}/file-preview`) {
              const size = Number(response.headers.get("content-length"));
              assert(size === config.bytes);
              stats.fileResponses++;
              stats.bodyBytes += size;
            } else if (path === "/api/host/device-session/grant") stats.grantResponses++;
          }
          return response;
        },
      );
      assert(registration);
      const signal = AbortSignal.timeout(10000);
      while (!registration.connected) await sleep(10, undefined, { signal });
      const invitations = Array.from({ length: config.clients }, () => {
        const invite = host.devices.issue({
          scope: "selected_workspaces",
          workspaceIds: [workspaceId],
          capabilities: ["read"],
          relay: true,
        });
        assert(invite);
        invite.routes = invite.routes.filter((r) => r.kind === "relay");
        assert(invite.routes.length === 1 && invite.routes[0]?.origin === config.relayUrl);
        return invite;
      });
      return { connector: registration, ready: { workspaceId, invitations } };
    },
    sample() {
      const sample = { ...stats, pulls: null };
      stats.queries = stats.fileResponses = stats.grantResponses = stats.bodyBytes = 0;
      return sample;
    },
    async close() {
      try {
        await registration?.close();
      } finally {
        await host.close();
      }
    },
  };
}
