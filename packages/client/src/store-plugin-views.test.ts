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
  const { workspaceId, ...toggle } = input;
  const sendTyped = () => api.command(workspaceId, "plugin.input", toggle, undefined, "typed-input");
  await expect(sendTyped()).rejects.toThrow("unsupported_channel");
  await expect(
    api.command("ws", "plugin.invoke", {
      installationId: "private",
      generation: 1,
      actionId: "open",
      resourceRefs: [],
      input: {},
    }),
  ).rejects.toThrow("unsupported_channel");
  await expect(api.tools("ws")).rejects.toThrow("unsupported_channel");
  await expect(api.releaseSource("ws", { handle: "review", sourceDigest: "a".repeat(64) })).rejects.toThrow(
    "unsupported_channel",
  );
  await expect(api.watchWorkspaceFiles("ws").next()).rejects.toThrow("unsupported_channel");
  await expect(api.reviewWorkspaceBatch("ws", { runId: "visible", rootPath: "" })).rejects.toThrow();
  await expect(send()).rejects.toThrow("unsupported_channel");
  expect(fetch).not.toHaveBeenCalled();
  await api.run("ws", "visible");
  await expect(sendTyped()).resolves.toMatchObject({ status: "accepted" });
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
  await expect(sendTyped()).rejects.toThrow("unsupported_channel");
  await expect(api.run("ws", "visible")).rejects.toThrow("stale_frame");
  current = { ...run, seq: 5, frame: { ...run.frame!, revision: 2 } };
  await api.run("ws", "visible");
  await expect(send({ revision: 2 }, "updated")).resolves.toMatchObject({ status: "accepted" });
  api.clear();
  await expect(send({ revision: 2 })).rejects.toThrow("unsupported_channel");
  expect(commands).toEqual(["typed-input", "verified", "updated"]);
});

it("retires store toggles on malformed or stale frames until a valid refresh", async () => {
  vi.stubGlobal("__RAMULUS_STORE_BUILD__", true);
  const { createHostClient } = await import("./host-client.ts");
  let wire: unknown = run;
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (!init?.body) return Response.json(wire);
    const { commandId } = JSON.parse(String(init.body));
    return Response.json({ commandId, status: "accepted", result: {}, error: null, at: 1 });
  });
  const client = createHostClient({ baseUrl: "http://host.local", token: "fixture", fetch });
  const api = client.plugins!;
  const read = () => api.run("ws", "visible");
  const send = () => client.command("plugin.input", input, "blocked");
  await read();

  wire = { ...run, frame: { ...run.frame!, protocol: 2 } };
  await expect(read()).rejects.toMatchObject({ name: "HostProtocolDecodeError" });
  await expect(send()).rejects.toThrow("unsupported_channel");

  wire = { ...run, seq: 2, diagnostic: { code: "stale_frame", retry: "refresh" } };
  await expect(read()).resolves.toMatchObject({ diagnostic: { code: "stale_frame" } });
  await expect(send()).rejects.toThrow("unsupported_channel");

  wire = { ...run, seq: 3, frame: { ...run.frame!, offlinePage: true } };
  await expect(read()).rejects.toThrow("unsupported_channel");
  wire = run;
  await expect(read()).rejects.toThrow("stale_frame");
  await expect(send()).rejects.toThrow("unsupported_channel");
  expect(fetch).toHaveBeenCalledTimes(5);

  wire = { ...run, seq: 4, frame: { ...run.frame!, revision: 2 } };
  await read();
  await expect(client.command("plugin.input", { ...input, revision: 2 }, "fresh")).resolves.toMatchObject({
    status: "accepted",
  });
  expect(fetch).toHaveBeenCalledTimes(7);
});

it("allows ordinary conversations but blocks private plugin copies before sending a store request", async () => {
  vi.stubGlobal("__RAMULUS_STORE_BUILD__", true);
  const { Command, PluginEditReference } = await import("@ramulus/core");
  const { createHostClient } = await import("./host-client.ts");
  const create = {
    workspaceId: "ws",
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "ask" as const,
    parentId: null,
    text: "Test",
    mentions: [],
  };
  const pluginDraft = PluginEditReference.parse({
    hostId: "host",
    dataEpoch: "epoch",
    workspaceId: "ws",
    draftId: "draft",
    revision: 1,
    sourceDigest: "a".repeat(64),
  });
  const command = { type: "agent.create", commandId: "ordinary-create", ...create };
  expect(Command.safeParse(command).success).toBe(true);
  expect(Command.safeParse({ ...command, pluginDraft }).success).toBe(false);
  const fetch = vi.fn(async () =>
    Response.json({ commandId: command.commandId, status: "accepted", result: {}, error: null, at: 1 }),
  );
  const client = createHostClient({ baseUrl: "http://host.local", token: "fixture", fetch });
  await expect(client.command("agent.create", { ...create, pluginDraft }, "private-copy")).rejects.toThrow(
    "unsupported_channel",
  );
  expect(fetch).not.toHaveBeenCalled();
  await expect(client.command("agent.create", create, command.commandId)).resolves.toMatchObject({
    status: "accepted",
  });
  expect(fetch).toHaveBeenCalledOnce();
});

it("does not let a full Host enable authoring, source access or an offline WebView in the built-in ranking", async () => {
  vi.stubGlobal("__RAMULUS_STORE_BUILD__", true);
  const { createHostClient } = await import("./host-client.ts");
  const support = {
    protocol: 1,
    hostApi: 1,
    sdkMajor: 1,
    sdkMinor: 2,
    views: [1],
    entries: ["builtin", "script"],
    capabilities: ["workspace.changes.read", "state.write"],
    features: [
      "toggle",
      "web-data-view",
      "web-sections",
      "web-graphics",
      "personal-github",
      "github-source",
      "private-source-bundle",
      "draft-agent-copy",
    ],
  };
  let current = run;
  const fetch = vi.fn(async (path: unknown) =>
    Response.json(String(path).includes("/capabilities") ? support : current),
  );
  const client = createHostClient({ baseUrl: "http://host.local", token: "fixture", fetch });
  const api = client.plugins!;
  await expect(api.capabilities()).resolves.toMatchObject({
    entries: ["builtin"],
    capabilities: ["workspace.changes.read"],
    features: ["toggle"],
  });
  await expect(api.drafts("ws")).rejects.toThrow("unsupported_channel");
  await expect(api.registry("ws", "refresh")).rejects.toThrow("unsupported_channel");
  await expect(api.prepareSource("ws", "{}")).rejects.toThrow("unsupported_channel");
  await expect(api.prepareGithub("ws", "fixture")).rejects.toThrow("unsupported_channel");
  await expect(api.personalSync("ws", { type: "status" })).rejects.toThrow("unsupported_channel");
  // The typed API also excludes authoring from the wire schema.
  await expect(api.command("ws", "plugin.draft.create", { title: "Report" })).rejects.toThrow();
  await expect(client.command("plugin.draft.create", { workspaceId: "ws", title: "Report" }, "create")).rejects.toThrow(
    "unsupported_channel",
  );
  expect(fetch).toHaveBeenCalledOnce();

  await api.run("ws", "visible");
  const frame = run.frame!;
  if (frame.root.kind !== "panel") throw Error("Expected the ranking panel");
  current = {
    ...run,
    seq: 2,
    result: { rows: [{ path: "charts", lines: 96, area: "staged" }], missing: 0, truncated: 0 },
    frame: {
      ...frame,
      revision: 2,
      root: {
        ...frame.root,
        children: [
          ...frame.root.children,
          {
            kind: "webView",
            key: "report",
            title: "Test coverage",
            columns: ["Name", "%"],
            rows: [["charts", 96]],
            details: [[{ kind: "meter", key: "value", label: "charts", value: 96, max: 100 }]],
            chartColumn: 1,
          },
        ],
      },
    },
  };
  await expect(api.run("ws", "visible")).rejects.toThrow("unsupported_channel");
  const { workspaceId, ...toggle } = input;
  await expect(api.command(workspaceId, "plugin.input", toggle)).rejects.toThrow("unsupported_channel");
  expect(fetch).toHaveBeenCalledTimes(3);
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

const panel = {
  workspaceId: "ws",
  installationId: "p-report",
  generation: 1,
  digest: "a".repeat(64),
  title: "Report",
  status: "active",
  origin: "private",
  entry: "script",
  view: "open",
  actions: ["open"],
};

it.each([false, true])("allows only validated Nightly shared panels, with remote views %s", async (remote) => {
  vi.stubGlobal("__RAMULUS_STORE_BUILD__", true);
  vi.stubGlobal("__RAMULUS_REMOTE_PLUGINS__", remote);
  const { createHostClient } = await import("./host-client.ts");
  const { result: _result, ...base } = run;
  const shared = {
    ...base,
    installationId: panel.installationId,
    frame: {
      ...run.frame!,
      root: {
        kind: "panel",
        title: "Report",
        key: "root",
        children: [{ kind: "text", key: "report", text: "Today" }],
      },
    },
  };
  let current: unknown = shared;
  const commands: string[] = [];
  const fetch = vi.fn(async (path: unknown, init?: RequestInit) => {
    if (init?.body) {
      const { commandId } = JSON.parse(String(init.body));
      commands.push(commandId);
      return Response.json({ commandId, status: "accepted", result: {}, error: null, at: 1 });
    }
    if (String(path).includes("/installations")) {
      expect(String(path).includes("remoteViews=1")).toBe(remote);
      return Response.json({
        canManage: true,
        items: [panel, { ...panel, installationId: "hidden", actions: ["open", "admin"] }],
        cursor: "p-report",
        seq: 1,
      });
    }
    if (String(path).includes("/changes"))
      return Response.json({
        seq: 2,
        reset: false,
        events: [
          {
            workspaceId: "ws",
            seq: 2,
            type: "plugin.access.changed",
            resourceId: "workspace",
            revision: 1,
            status: "revoked",
          },
        ],
      });
    return Response.json(current);
  });
  const client = createHostClient({ baseUrl: "http://host.local", token: "fixture", fetch });
  const api = client.plugins!;
  const invoke = { installationId: panel.installationId, generation: 1, actionId: "open", resourceRefs: [], input: {} };
  const send = () => api.command("ws", "plugin.invoke", invoke, undefined, "cmd-share");
  await expect(send()).rejects.toThrow("unsupported_channel");
  expect(await api.list("ws")).toEqual({
    canManage: false,
    items: remote ? [panel] : [],
    cursor: remote ? "p-report" : null,
    seq: 1,
  });
  if (!remote) {
    await expect(send()).rejects.toThrow("unsupported_channel");
    await expect(api.run("ws", "visible")).rejects.toThrow("unsupported_channel");
    return;
  }
  await expect(send()).resolves.toMatchObject({ status: "accepted" });
  await expect(client.command("plugin.invoke", { workspaceId: "ws", ...invoke }, "cmd-other")).resolves.toMatchObject({
    status: "accepted",
  });
  for (const change of [
    { generation: 2 },
    { resourceRefs: ["file"] },
    { input: { path: "a" } },
    { installationId: "hidden" },
  ])
    await expect(api.command("ws", "plugin.invoke", { ...invoke, ...change })).rejects.toThrow("unsupported_channel");
  await expect(api.run("ws", "visible")).resolves.toEqual(shared);
  await expect(client.command("plugin.input", input, "cmd-fake")).rejects.toThrow("unsupported_channel");
  current = { ...shared, frame: run.frame };
  await expect(api.run("ws", "visible")).rejects.toThrow("unsupported_channel");
  await api.changes("ws", 1);
  await expect(send()).rejects.toThrow("unsupported_channel");
  current = shared;
  await expect(api.run("ws", "visible")).rejects.toThrow("unsupported_channel");
  await api.list("ws");
  api.clear();
  await expect(send()).rejects.toThrow("unsupported_channel");
  expect(commands).toEqual(["cmd-share", "cmd-other"]);
});

it.each([false, true])("detaches revoked Nightly catalog readers (clear session: %s)", async (clearSession) => {
  vi.stubGlobal("__RAMULUS_STORE_BUILD__", true);
  vi.stubGlobal("__RAMULUS_REMOTE_PLUGINS__", true);
  const { createHostClient } = await import("./host-client.ts");
  const revoke = {
    seq: 2,
    reset: false,
    events: [
      {
        seq: 2,
        type: "plugin.access.changed",
        workspaceId: "ws",
        resourceId: "workspace",
        status: "revoked",
        revision: 1,
      },
    ],
  };
  let begin!: (signal: AbortSignal) => void;
  let complete!: (response: Response) => void;
  const started = new Promise<AbortSignal>((resolve) => {
    begin = resolve;
  });
  const pending = new Promise<Response>((resolve) => {
    complete = resolve;
  });
  let reads = 0;
  const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("/events"))
      return new Response(`event: plugins\ndata: ${JSON.stringify(revoke)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    if (!String(url).includes("/installations")) throw new Error("unexpected request");
    if (++reads === 1) {
      begin(init!.signal!);
      return pending;
    }
    return Response.json({ canManage: false, items: [], cursor: null, seq: 2 });
  });
  const api = createHostClient({ baseUrl: "http://host.local", token: "fixture", fetch }).plugins!;
  const stale = Promise.allSettled([api.list("ws"), api.list("ws")]);
  const transport = await started;
  for await (const batch of api.events("ws", 1, AbortSignal.timeout(3000))) expect(batch).toEqual(revoke);
  expect(await stale).toEqual(
    Array(2).fill({ status: "rejected", reason: expect.objectContaining({ name: "AbortError" }) }),
  );
  expect(transport.aborted).toBe(false);
  expect((await api.list("ws")).items).toEqual([]);
  expect(reads).toBe(2);
  if (clearSession) api.clear();
  expect(transport.aborted).toBe(clearSession);
  complete(Response.json({ canManage: false, items: [panel], cursor: null, seq: 1 }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await expect(
    api.command("ws", "plugin.invoke", {
      installationId: panel.installationId,
      generation: 1,
      actionId: "open",
      resourceRefs: [],
      input: {},
    }),
  ).rejects.toThrow("unsupported_channel");
});

it("keeps verified Nightly panels across catalog pages and drops late continuations after a reset", async () => {
  vi.stubGlobal("__RAMULUS_STORE_BUILD__", true);
  vi.stubGlobal("__RAMULUS_REMOTE_PLUGINS__", true);
  const { createHostClient } = await import("./host-client.ts");
  const first = Array.from({ length: 50 }, (_, i) => ({ ...panel, installationId: `p-${i + 10}` }));
  const last = { ...panel, installationId: "p-60", generation: 2 };
  let seq = 1;
  let pending: Promise<void> | undefined;
  const fetch = vi.fn(async (path: unknown, init?: RequestInit) => {
    if (init?.body) {
      const { commandId } = JSON.parse(String(init.body));
      return Response.json({ commandId, status: "accepted", result: {}, error: null, at: 1 });
    }
    if (String(path).includes("/changes")) return Response.json({ seq: 3, reset: true, events: [] });
    const params = new URL(String(path)).searchParams;
    expect(params.get("remoteViews")).toBe("1");
    if (!params.has("cursor")) return Response.json({ canManage: false, items: first, cursor: "p-59", seq });
    expect(params.get("cursor")).toBe("p-59");
    await pending;
    return Response.json({
      canManage: false,
      items: [last, { ...last, installationId: "p-61", pinned: true }],
      cursor: null,
      seq,
    });
  });
  const api = createHostClient({ baseUrl: "http://host.local", token: "fixture", fetch }).plugins!;
  const send = (installationId: string, generation: number) =>
    api.command("ws", "plugin.invoke", { installationId, generation, actionId: "open", resourceRefs: [], input: {} });
  const page = await api.list("ws");
  expect(page.items).toHaveLength(50);
  expect(page.cursor).toBe("p-59");
  await expect(send("p-60", 2)).rejects.toThrow("unsupported_channel");
  expect((await api.list("ws", page.cursor!)).items).toEqual([last]);
  await expect(send("p-10", 1)).resolves.toMatchObject({ status: "accepted" });
  await expect(send("p-60", 2)).resolves.toMatchObject({ status: "accepted" });
  await expect(send("p-61", 2)).rejects.toThrow("unsupported_channel");
  await api.list("ws");
  await expect(send("p-60", 2)).resolves.toMatchObject({ status: "accepted" });
  seq++;
  await api.list("ws");
  await expect(send("p-60", 2)).rejects.toThrow("unsupported_channel");
  let complete!: () => void;
  pending = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const late = api.list("ws", page.cursor!);
  await api.changes("ws", seq);
  complete();
  await late;
  await expect(send("p-10", 1)).rejects.toThrow("unsupported_channel");
  await expect(send("p-60", 2)).rejects.toThrow("unsupported_channel");
});
