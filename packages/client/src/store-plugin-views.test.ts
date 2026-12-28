import type { PluginRun } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const input = { workspaceId: "ws", instance: "visible", generation: 1, revision: 1, event: "e1", value: true };
const run: PluginRun = {
  workspaceId: "ws",
  installationId: "builtin-changes-ranking",
  generation: 1,
  runId: "visible",
  actionId: "open",
  mode: "read",
  status: "succeeded",
  seq: 1,
  result: { rows: [], missing: 0, truncated: 0 },
  frame: {
    protocol: 1,
    instance: "visible",
    generation: 1,
    revision: 1,
    root: {
      kind: "panel",
      title: "plugins.ranking",
      key: "root",
      children: [{ kind: "toggle", key: "includeTests", label: "plugins.includeTests", event: "e1", checked: false }],
    },
  },
};

function updates() {
  const identity = { workspaceId: "ws", revision: 2, commandId: "private" };
  return {
    seq: 5,
    reset: false,
    events: [
      { ...identity, seq: 2, type: "plugin.draft.changed", resourceId: "other", status: "ready" },
      { ...identity, seq: 3, type: "plugin.installation.changed", resourceId: "private", status: "active" },
      { ...identity, seq: 4, type: "plugin.run.changed", resourceId: "other", status: "succeeded" },
      { ...identity, seq: 5, type: "plugin.run.changed", resourceId: "visible", status: "succeeded" },
    ],
  };
}

it("binds store commands to a verified toggle and invalidates it on a newer event or session change", async () => {
  vi.stubGlobal("__RAMULUS_STORE_BUILD__", true);
  const { createHostClient } = await import("./host-client.ts");
  const commands: string[] = [];
  let current = run;
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.body) {
      const { commandId } = JSON.parse(String(init.body));
      commands.push(commandId);
      return Response.json({ commandId, status: "accepted", result: {}, error: null, at: 1 });
    }
    return Response.json(String(_url).includes("/changes") ? updates() : current);
  });
  const client = createHostClient({ baseUrl: "http://host.local", token: "fixture", fetch });
  const api = client.plugins!;
  const send = (patch: Partial<typeof input> = {}, id = "rejected") =>
    client.command("plugin.input", { ...input, ...patch }, id);
  await expect(send()).rejects.toThrow("unsupported_channel");
  await api.run("ws", "visible");
  await expect(send({}, "verified")).resolves.toMatchObject({ status: "accepted" });
  for (const changed of [
    { generation: 2 },
    { workspaceId: "other" },
    { instance: "other" },
    { event: "e2" },
    { revision: 2 },
  ]) {
    await expect(send(changed)).rejects.toThrow("unsupported_channel");
  }
  const page = await api.changes("ws", 1);
  expect(page).toEqual({
    seq: 5,
    reset: false,
    events: [
      {
        workspaceId: "ws",
        revision: 2,
        seq: 5,
        type: "plugin.run.changed",
        resourceId: "visible",
        status: "succeeded",
      },
    ],
  });
  await expect(send()).rejects.toThrow("unsupported_channel");
  await expect(api.run("ws", "visible")).rejects.toThrow("stale_frame");
  current = { ...run, seq: 5, frame: { ...run.frame!, revision: 2 } };
  await api.run("ws", "visible");
  await expect(send({ revision: 2 }, "updated")).resolves.toMatchObject({ status: "accepted" });
  api.clear();
  await expect(send({ revision: 2 })).rejects.toThrow("unsupported_channel");
  expect(commands).toEqual(["verified", "updated"]);
});

it("keeps the store SSE cursor and revocations without exposing draft, publisher or unrelated run identities", async () => {
  vi.stubGlobal("__RAMULUS_STORE_BUILD__", true);
  const { createPluginClient } = await import("./plugin-client.ts");
  const revoke = {
    seq: 6,
    reset: false,
    events: [
      {
        seq: 6,
        workspaceId: "ws",
        type: "plugin.access.changed",
        resourceId: "private",
        commandId: "secret",
        status: "revoked",
        revision: 3,
      },
    ],
  };
  const api = createPluginClient(
    vi.fn(),
    async () =>
      new ReadableStream({
        start(c) {
          for (const batch of [updates(), revoke])
            c.enqueue(new TextEncoder().encode(`event: plugins\ndata: ${JSON.stringify(batch)}\n\n`));
          c.close();
        },
      }),
  );
  const batches = [];
  for await (const batch of api.events("ws", 1, AbortSignal.timeout(3000))) batches.push(batch);
  expect(batches).toEqual([
    { seq: 5, events: [], reset: false },
    {
      seq: 6,
      reset: false,
      events: [
        {
          seq: 6,
          type: "plugin.access.changed",
          resourceId: "workspace",
          workspaceId: "ws",
          status: "revoked",
          revision: 3,
        },
      ],
    },
  ]);
});
