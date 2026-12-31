import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Routes } from "@ramulus/core";
import { expect, it, vi } from "vitest";

it("keeps plugin requests and recovery off in a non-preview Host even when a client asks for them", async () => {
  vi.stubGlobal("__RAMULUS_PLUGIN_PREVIEW__", false);
  const home = mkdtempSync(join(tmpdir(), "plugin-channel-"));
  try {
    const { createHost } = await import("../host.ts");
    const { createApp } = await import("../server.ts");
    const { executeCommand } = await import("../application/commands.ts");
    const { PluginService } = await import("../application/plugins/service.ts");
    const recover = vi.spyOn(PluginService.prototype, "recover");
    const loadPrivatePlugins = vi.fn();
    const host = createHost(
      {
        home,
        dataDir: join(home, "host"),
        personalDir: join(home, "personal"),
        host: "127.0.0.1",
        port: 0,
        hostName: "Channel test",
        webDist: null,
      },
      { adapters: [], probeOnStart: false, nativeSyncHome: home, loadPrivatePlugins },
    );
    try {
      const app = createApp(host);
      const headers = { authorization: `Bearer ${host.token}`, "content-type": "application/json" };
      const snapshot = host.snapshot();
      const workspaceId = snapshot.workspaces[0]!.id;
      const features = snapshot.host.compatibility?.features;
      expect(features).toContain("settings-v1");
      expect(features).not.toContain("plugins-v1");
      expect(features).not.toContain("plugin-activity-hints-v1");
      expect(features).not.toContain("plugin-script-loader-v1");
      expect(recover).not.toHaveBeenCalled();
      for (const path of [
        Routes.pluginCapabilities,
        `${Routes.pluginInstallations}?workspaceId=${workspaceId}&distribution=nightly`,
        `${Routes.events}?plugins=1&stream=plugins&workspaceId=${workspaceId}`,
      ]) {
        const response = await app.request(path, { headers });
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: { code: "unsupported_channel" } });
      }
      const draft = {
        type: "plugin.draft.create" as const,
        commandId: "cmd-preview-disabled",
        workspaceId,
        title: "Example",
      };
      const response = await app.request(Routes.commands, { method: "POST", headers, body: JSON.stringify(draft) });
      expect(response.status).toBe(404);
      expect(await executeCommand(host, draft)).toMatchObject({
        status: "rejected",
        error: { code: "unsupported_channel" },
      });
      const create = await executeCommand(host, {
        type: "agent.create",
        commandId: "cmd-preview-disabled-copy",
        workspaceId,
        executor: "claude",
        model: null,
        effort: null,
        parentId: null,
        text: "Edit",
        mentions: [],
        pluginDraft: {
          workspaceId,
          hostId: host.hostId,
          dataEpoch: host.identity.identity.dataEpoch,
          draftId: "pd-example",
          revision: 1,
          sourceDigest: "0".repeat(64),
        },
      });
      expect(create.error?.code).toBe("unsupported_channel");
      expect(host.snapshot().agents).toEqual(snapshot.agents);
      const watch = vi.spyOn(host.pluginService, "watchFirstActivity");
      const ctrl = new AbortController();
      const stream = await app.request(`${Routes.events}?pluginHints=1&since=${snapshot.seq}`, {
        headers,
        signal: ctrl.signal,
      });
      try {
        expect(stream.headers.get("content-type")).toContain("text/event-stream");
        expect(watch).not.toHaveBeenCalled();
      } finally {
        ctrl.abort();
        await stream.body?.cancel();
      }
      expect(loadPrivatePlugins).not.toHaveBeenCalled();
    } finally {
      await host.close();
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
