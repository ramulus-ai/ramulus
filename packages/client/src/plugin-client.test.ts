import { HostAccessRoutes, Routes } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { HostRequestError } from "./errors.ts";
import { createPluginClient } from "./plugin-client.ts";
import { observePlugins } from "./plugin-projection.ts";

it("rejects a turn hook review that changes the Agent, Library condition or bounded inputs", async () => {
  const request = {
    agentId: "a-one",
    hookId: "lib-one",
    installationId: "pd-one",
    actionId: "count",
    input: { staged: true },
    maxRuns: 2,
    hours: 3,
  };
  const target = {
    ...request,
    workspaceId: "w-one",
    trigger: "turn-end",
    condition: "local-interactive-success",
    executor: "pi",
    hookRevision: 1,
    entryRevision: 2,
    generation: 3,
    origin: "private",
    entry: "builtin",
    title: "Review",
    digest: "a".repeat(64),
    lifetime: "host-session",
    capability: "workspace.changes.read",
    expiresAt: 60000,
  };
  const review = {
    ...target,
    handle: "phook-one",
    requestDigest: "b".repeat(64),
    confirmBefore: 5000,
    replacing: null,
  };
  let wire: unknown = review;
  const api = createPluginClient(async (schema) => schema.parse(wire), vi.fn());
  expect(await api.reviewTurnHook("w-one", request)).toEqual(review);
  for (const change of [
    { workspaceId: "w-two" },
    { agentId: "a-two" },
    { hookId: "lib-two" },
    { input: {} },
    { hours: 4 },
    { maxRuns: 3 },
  ]) {
    wire = { ...review, ...change };
    await expect(api.reviewTurnHook("w-one", request)).rejects.toThrow("scope_changed");
  }
  wire = { ...review, hookRevision: undefined };
  await expect(api.reviewTurnHook("w-one", request)).rejects.toThrow();
  wire = [{ ...target, authorizationId: "pauto-hook", approvedAt: 1, remaining: 2, status: "armed", last: null }];
  await expect(api.turnHooks("w-two")).rejects.toThrow("scope_changed");
  expect(await api.turnHooks("w-one")).toEqual(wire);
});

it("provides typed workspace root and batch methods over command receipts", async () => {
  const root = {
    handle: "pws-root",
    workspaceId: "w-one",
    rootPath: "src",
    rootDigest: "a".repeat(64),
    treeDigest: "b".repeat(64),
    expiresAt: 10000,
  };
  const operations = [{ type: "create" as const, path: "generated.ts", kind: "file" as const, text: "ok\n" }];
  const preview = {
    ...root,
    treeDigest: "c".repeat(64),
    requestDigest: "d".repeat(64),
    expiresAt: 9000,
    operations,
    changes: [{ type: "create" as const, path: "generated.ts", beforeVersion: null, afterBytes: 3 }],
  };
  const calls: string[] = [];
  const client = createPluginClient(async (schema, path, init) => {
    if (path === Routes.commands) {
      const body = JSON.parse(String(init?.body));
      calls.push(body.type);
      const result =
        body.type === "plugin.workspace.root.open"
          ? { workspaceRoot: JSON.stringify(root) }
          : body.type === "plugin.workspace.batch.preview"
            ? { workspacePreview: JSON.stringify(preview) }
            : {
                handle: root.handle,
                requestDigest: preview.requestDigest,
                applied: "1",
                rootDigest: root.rootDigest,
                treeDigest: preview.treeDigest,
              };
      return schema.parse({ commandId: body.commandId, status: "accepted", result, error: null, at: 1 });
    }
    throw new Error(`unexpected path ${path}`);
  }, vi.fn());

  expect(await client.openWorkspaceRoot("w-one", "src")).toEqual(root);
  expect(await client.previewWorkspaceBatch("w-one", { handle: root.handle, operations })).toEqual(preview);
  expect(
    await client.applyWorkspaceBatch("w-one", {
      handle: root.handle,
      requestDigest: preview.requestDigest,
      operations,
    }),
  ).toMatchObject({ applied: 1, handle: root.handle });
  expect(calls).toEqual([
    "plugin.workspace.root.open",
    "plugin.workspace.batch.preview",
    "plugin.workspace.batch.apply",
  ]);
});

it("reads generation-bound Agent plugin tools through the typed client", async () => {
  const tool = {
    id: "plugin-pd-one-dedupe",
    title: "Dedupe · dedupe",
    description: "Run the dedupe action from Dedupe.",
    workspaceId: "w-one",
    installationId: "pd-one",
    actionId: "dedupe",
    generation: 3,
    digest: "a".repeat(64),
    entry: "script" as const,
    input: { kind: "string" as const },
    output: { kind: "string" as const },
    effects: ["read" as const],
    uses: [],
    optionalUses: [],
    command: { type: "plugin.invoke" as const, installationId: "pd-one", actionId: "dedupe", generation: 3 },
  };
  const client = createPluginClient(async (schema, path) => {
    expect(path).toBe(`${Routes.pluginTools}?workspaceId=w-one`);
    return schema.parse([tool]);
  }, vi.fn());
  expect(await client.tools("w-one")).toEqual([tool]);
});

it("exposes a validated plugin command transport without replaying or rewriting receipts", async () => {
  const bodies: Record<string, unknown>[] = [];
  const client = createPluginClient(async (schema, path, init) => {
    expect(path).toBe(Routes.commands);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return schema.parse({
      commandId: body.commandId,
      status: "accepted",
      result: { runId: "prun-one" },
      error: null,
      at: 1,
    });
  }, vi.fn());

  const receipt = await client.command("w-one", "plugin.cancel", { runId: "prun-one" });
  expect(receipt).toMatchObject({ status: "accepted", result: { runId: "prun-one" } });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ type: "plugin.cancel", workspaceId: "w-one", runId: "prun-one" });
  expect(typeof bodies[0]?.commandId).toBe("string");

  await expect(client.command("w-one", "plugin.cancel", { runId: "" })).rejects.toThrow();
  expect(bodies).toHaveLength(1);

  const controller = new AbortController();
  controller.abort();
  await expect(
    client.command("w-one", "plugin.cancel", { runId: "prun-two" }, controller.signal),
  ).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(bodies).toHaveLength(1);
});

it("rejects a receipt whose command ID does not match the request", async () => {
  const client = createPluginClient(
    async (schema) => schema.parse({ commandId: "different", status: "accepted", result: {}, error: null, at: 1 }),
    vi.fn(),
  );
  await expect(client.command("w-one", "plugin.cancel", { runId: "prun-one" })).rejects.toThrow("scope_changed");
});

it("preserves a rejected receipt for callers that need to inspect the Host decision", async () => {
  const client = createPluginClient(
    async (schema, _path, init) =>
      schema.parse({
        commandId: (JSON.parse(String(init?.body)) as { commandId: string }).commandId,
        status: "rejected",
        result: null,
        error: { code: "generation_conflict", message: "The plugin changed while this command was pending" },
        at: 42,
      }),
    vi.fn(),
  );

  const receipt = await client.command("w-one", "plugin.cancel", { runId: "prun-one" });
  expect(receipt).toMatchObject({
    status: "rejected",
    error: { code: "generation_conflict", message: "The plugin changed while this command was pending" },
  });
  expect(receipt.result).toBeNull();
});

it("reuses an explicit command ID and recovers its receipt without replaying", async () => {
  const calls: string[] = [];
  const commandId = "pplugin-recover-one";
  const client = createPluginClient(async (schema, path, init) => {
    calls.push(path);
    if (path === Routes.commands) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.commandId).toBe(commandId);
      return schema.parse({ commandId, status: "accepted", result: { runId: "prun-one" }, error: null, at: 7 });
    }
    if (path === HostAccessRoutes.receipt(commandId))
      return schema.parse({ commandId, status: "accepted", result: { runId: "prun-one" }, error: null, at: 7 });
    throw Error(`unexpected path ${path}`);
  }, vi.fn());

  const sent = await client.command("w-one", "plugin.cancel", { runId: "prun-one" }, undefined, commandId);
  expect(await client.getReceipt(commandId)).toEqual(sent);
  expect(calls).toEqual([Routes.commands, HostAccessRoutes.receipt(commandId)]);
});

it("returns null for a missing plugin receipt and rejects a mismatched receipt", async () => {
  const missing = createPluginClient(async () => {
    throw new HostRequestError(404, "receipt_not_found", "Missing");
  }, vi.fn());
  await expect(missing.getReceipt("pplugin-missing")).resolves.toBeNull();

  const mismatched = createPluginClient(
    async (schema) => schema.parse({ commandId: "other", status: "accepted", result: {}, error: null, at: 1 }),
    vi.fn(),
  );
  await expect(mismatched.getReceipt("pplugin-one")).rejects.toThrow("scope_changed");
});

it("checks every reviewed plan parameter and keeps workspace schedules out of the read cache", async () => {
  const request = {
    scheduleId: "s-one",
    installationId: "pd-one",
    actionId: "open",
    input: { includeTests: false },
    maxRuns: 3,
    hours: 4,
  };
  const target = {
    ...request,
    workspaceId: "w-local",
    scheduleRevision: 3,
    scheduleTitle: "Review",
    timeZone: "UTC",
    cadence: { kind: "hourly", minute: 0 },
    missedPolicy: "skip",
    generation: 1,
    digest: "d".repeat(64),
    title: "Change list",
    origin: "private",
    entry: "builtin",
    trigger: "automatic-success",
    lifetime: "host-session",
    capability: "workspace.changes.read",
    expiresAt: 36000000,
  };
  const review = {
    ...target,
    handle: "pplan-review",
    requestDigest: "a".repeat(64),
    confirmBefore: 120000,
    replacing: null,
  };
  let wire: unknown = review;
  const client = createPluginClient(async (schema) => schema.parse(wire), vi.fn());
  expect(await client.reviewAutomation("w-local", request)).toEqual(review);
  for (const altered of [
    { workspaceId: "w-other" },
    { actionId: "count" },
    { input: { includeTests: true } },
    { hours: 5 },
    { maxRuns: 4 },
    { scheduleId: "s-two" },
    { installationId: "pd-two" },
  ]) {
    wire = { ...review, ...altered };
    await expect(client.reviewAutomation("w-local", request)).rejects.toThrow("scope_changed");
  }
  wire = [{ ...target, authorizationId: "pauto-one", approvedAt: 1000, status: "armed", remaining: 3, last: null }];
  await expect(client.automations("w-other")).rejects.toThrow("scope_changed");
  expect(await client.automations("w-local")).toEqual(wire);
  wire = [];
  expect(await client.automations("w-local")).toEqual([]);
});

function setup() {
  const page = { items: [], canManage: true, seq: 3, cursor: null };
  const calls: Array<{ signal: AbortSignal; finish: () => void }> = [];
  const client = createPluginClient(
    (schema, _path, init) =>
      new Promise((resolve) => {
        calls.push({ signal: init!.signal!, finish: () => resolve(schema.parse(page)) });
      }),
    vi.fn(),
  );
  return { client, page, calls };
}
it("waits for the first committed activity, resets an idle stream, and ignores stale sessions", () => {
  const { client, calls } = setup();
  const hints = client.authoring;
  const first = client.session;
  const states: Array<boolean | null> = [];
  const stop = hints.observe(() => states.push(hints.snapshot()));
  expect(hints.snapshot()).toBeNull();
  hints.receive(first, false);
  hints.receive(first, null);
  hints.receive(first, false);
  hints.receive(first, true);
  hints.receive(first, false);
  hints.receive(first, null);
  client.clear();
  hints.receive(first, true);
  expect(hints.snapshot()).toBeNull();
  stop();
  hints.receive(client.session, true);
  expect(hints.snapshot()).toBe(true);
  expect(states).toEqual([false, null, false, true, null]);
  expect(calls).toHaveLength(0);
});
it("coalesces ten simultaneous projections, cancels one reader and releases the response", async () => {
  const { client, page, calls } = setup();
  const controllers = Array.from({ length: 10 }, () => new AbortController());
  const reads = controllers.map((c) => client.list("w-one", undefined, c.signal));
  await Promise.resolve();
  expect(calls).toHaveLength(1);
  controllers[0]!.abort();
  await expect(reads[0]).rejects.toMatchObject({ name: "AbortError" });
  expect(calls[0]!.signal.aborted).toBe(false);
  calls[0]!.finish();
  expect(await Promise.all(reads.slice(1))).toEqual(Array(9).fill(page));
  const second = client.list("w-one");
  await Promise.resolve();
  expect(calls).toHaveLength(2);
  calls[1]!.finish();
  await expect(second).resolves.toEqual(page);
});

it("isolates a foreign or unknown view without failing the activity card or returning stale callbacks", async () => {
  const run = {
    runId: "trial",
    generation: 2,
    status: "succeeded",
    mode: "sample",
    workspaceId: "w-one",
    installationId: "draft",
    actionId: "open",
    frame: {
      protocol: 1,
      instance: "trial",
      generation: 2,
      revision: 4,
      root: {
        kind: "panel",
        key: "root",
        title: "Sample",
        children: [{ kind: "toggle", key: "toggle", label: "Toggle", checked: true, event: "secret" }],
      },
    },
    task: { status: "available" },
    result: 1,
  };
  for (const frame of [
    { ...run.frame, instance: "another" },
    { ...run.frame, generation: 1 },
    {
      ...run.frame,
      root: { ...run.frame.root, children: [...run.frame.root.children, { kind: "unknown", key: "second" }] },
    },
    { ...run.frame, protocol: 2 },
  ]) {
    const snapshot = { ...run, frame };
    const api = createPluginClient(
      async (schema, path) =>
        schema.parse(
          path.includes("activity")
            ? { seq: 3, draft: null, run: snapshot, proposal: null, installation: null }
            : snapshot,
        ),
      vi.fn(),
    );
    for (const view of [await api.run("w-one", "trial"), (await api.draftActivity("w-one", "draft")).run]) {
      expect(view).toMatchObject({
        runId: "trial",
        status: "succeeded",
        diagnostic: { code: "incompatible_contract", retry: "none" },
      });
      expect(view?.task).toBeUndefined();
      expect(view?.frame).toBeUndefined();
      expect(view?.result).toBeUndefined();
      expect(JSON.stringify(view)).not.toContain("secret");
    }
  }
});

it("backs off on empty successful handshakes followed by immediate EOF and permits an explicit retry", async () => {
  vi.useFakeTimers();
  try {
    const times: number[] = [];
    const start = Date.now();
    const client = createPluginClient(vi.fn(), async () => {
      times.push(Date.now() - start);
      return eventStream({ seq: 2, reset: false, events: [] });
    });
    const listener = vi.fn();
    const stop = observePlugins(client, "w-one", 2, listener);
    await vi.advanceTimersByTimeAsync(60000);
    expect(times).toEqual([0, 500, 1500, 3500, 7500, 15500]);
    expect(listener).toHaveBeenLastCalledWith(null, true);
    expect(vi.getTimerCount()).toBe(0);
    const next = observePlugins(client, "w-one", 2, listener);
    stop();
    await vi.advanceTimersByTimeAsync(10);
    expect(times.at(-1)).toBe(60000);
    next();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("revalidates two readers once after a lost batch with a simulated 150 ms round trip", async () => {
  vi.useFakeTimers();
  try {
    const cursors: string[] = [];
    const client = createPluginClient(vi.fn(), async (path) => {
      cursors.push(new URL(path, "https://example.test").searchParams.get("since")!);
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (cursors.length === 1) return eventStream({ seq: 2, reset: false, events: [change(2)] });
      if (cursors.length === 2) throw new Error("disconnected");
      return new ReadableStream<Uint8Array>({
        start(writer) {
          writer.enqueue(
            new TextEncoder().encode(
              `event: plugins\ndata: ${JSON.stringify({ seq: 4, reset: false, events: [change(3), change(4)] })}\n\n`,
            ),
          );
        },
      });
    });
    const a = vi.fn(),
      b = vi.fn();
    const stop = observePlugins(client, "w-one", 1, a);
    const second = observePlugins(client, "w-one", 1, b);
    await vi.advanceTimersByTimeAsync(2000);
    expect(cursors).toEqual(["1", "2", "2"]);
    expect(a.mock.calls).toEqual([
      [{ seq: 2, reset: false, events: [change(2)] }],
      [null],
      [{ seq: 4, reset: true, events: [] }],
    ]);
    expect(b.mock.calls).toEqual(a.mock.calls);
    stop();
    second();
    await vi.advanceTimersByTimeAsync(60000);
    expect(cursors).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("does not schedule a retry when its last listener leaves during the disconnect callback", async () => {
  vi.useFakeTimers();
  try {
    const client = createPluginClient(vi.fn(), async () => eventStream());
    const stop = observePlugins(client, "w-one", 1, () => stop());
    await vi.advanceTimersByTimeAsync(5);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("skips an abandoned mount and prevents an old session reading a late response", async () => {
  const { client, calls } = setup();
  const abort = new AbortController();
  const cancelled = client.list("w-a", undefined, abort.signal);
  abort.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(0);
  const old = client.list("w-a");
  const other = client.list("w-b");
  await Promise.resolve();
  expect(calls).toHaveLength(2);
  const oldSession = client.session;
  client.clear();
  expect(oldSession.aborted).toBe(true);
  expect(client.session).not.toBe(oldSession);
  expect(calls.every((c) => c.signal.aborted)).toBe(true);
  calls.forEach((c) => {
    c.finish();
  });
  await Promise.all([old, other].map((v) => expect(v).rejects.toMatchObject({ name: "AbortError" })));
  const next = client.list("w-a");
  await Promise.resolve();
  expect(calls).toHaveLength(3);
  calls[2]!.finish();
  await next;
});

it("preserves only the editing context across process replacement and drops it on authorization changes", async () => {
  const { client, calls } = setup();
  const first = client.session;
  const editing = client.editingSession;
  const read = client.list("same-workspace");
  await Promise.resolve();
  client.clear("process-restart");
  expect(first.aborted).toBe(true);
  expect(calls[0]?.signal.aborted).toBe(true);
  calls[0]?.finish();
  await expect(read).rejects.toMatchObject({ name: "AbortError" });
  expect(client.editingSession).toBe(editing);
  expect(editing.aborted).toBe(false);
  const next = client.session;
  client.clear();
  expect(editing.aborted).toBe(true);
  expect(next.aborted).toBe(true);
  expect(client.editingSession).not.toBe(editing);
});

it("starts a new stream at the new session cursor and stops the old reconnect loop", async () => {
  const calls: { path: string; signal: AbortSignal }[] = [];
  const client = createPluginClient(vi.fn(), async (path, signal) => {
    calls.push({ path, signal });
    return new ReadableStream({
      start(writer) {
        signal.addEventListener("abort", () => writer.close(), { once: true });
      },
    });
  });
  const stop = observePlugins(client, "w-one", 24, vi.fn());
  client.clear();
  const next = observePlugins(client, "w-one", 2, vi.fn());
  expect(calls.map((c) => new URL(c.path, "http://localhost").searchParams.get("since"))).toEqual(["24", "2"]);
  expect(calls[0]?.signal.aborted).toBe(true);
  stop();
  expect(calls[1]?.signal.aborted).toBe(false);
  next();
  expect(calls[1]?.signal.aborted).toBe(true);
});

const change = (seq: number, workspaceId = "w-one") => ({
  workspaceId,
  seq,
  resourceId: "installation",
  revision: 2,
  type: "plugin.installation.changed",
  status: "disabled",
});
function eventStream(...batches: unknown[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const batch of batches)
        controller.enqueue(new TextEncoder().encode(`event: plugins\ndata: ${JSON.stringify(batch)}\n\n`));
      controller.close();
    },
  });
}

it("exposes typed workspace invalidation events through the existing Host SSE stream", async () => {
  let path = "";
  const client = createPluginClient(vi.fn(), async (next) => {
    path = next;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            `event: workspace\ndata: ${JSON.stringify({
              type: "workspace.changes.dirty",
              workspaceId: "w-one",
              reason: "fs",
              paths: ["src/index.ts"],
              fileSizes: { "src/index.ts": 42 },
              at: 123,
            })}\n\n`,
          ),
        );
        controller.close();
      },
    });
  });
  const feed = client.watchWorkspaceFiles("w-one", 17);
  await expect(feed.next()).resolves.toMatchObject({
    value: { type: "workspace.changes.dirty", workspaceId: "w-one", paths: ["src/index.ts"] },
    done: false,
  });
  const query = new URL(path, "https://example.test").searchParams;
  expect(query.get("since")).toBe("17");
  expect(query.get("workspaceId")).toBe("w-one");
  expect(query.get("workspaceFiles")).toBe("1");
  expect(query.get("streamId")).toMatch(/^pplugin-/);
  await expect(feed.next()).resolves.toMatchObject({ done: true });
});

it("starts a workspace file watcher at the live boundary when no durable cursor is supplied", async () => {
  let path = "";
  const client = createPluginClient(vi.fn(), async (next) => {
    path = next;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  });
  const feed = client.watchWorkspaceFiles("w-one");
  await expect(feed.next()).resolves.toMatchObject({ done: true });
  const query = new URL(path, "https://example.test").searchParams;
  expect(query.has("since")).toBe(false);
  expect(query.get("workspaceFiles")).toBe("1");
});

it("invalidates only the affected workspace even if an old transport ignores abort", async () => {
  const calls: Array<{ signal: AbortSignal; finish: () => void }> = [];
  const client = createPluginClient(
    (schema, _path, init) =>
      new Promise((resolve) => {
        calls.push({
          signal: init!.signal!,
          finish: () => resolve(schema.parse({ items: [], seq: 1, cursor: null, canManage: true })),
        });
      }),
    async () => eventStream({ seq: 2, events: [change(2)], reset: false }),
  );
  const first = client.list("w-one");
  const second = client.list("w-two");
  await Promise.resolve();
  const feed = client.events("w-one", 1, new AbortController().signal);
  expect((await feed.next()).value).toMatchObject({ seq: 2 });
  expect(calls.map((c) => c.signal.aborted)).toEqual([true, false]);
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  for (const call of calls) call.finish();
  await expect(second).resolves.toMatchObject({ seq: 1 });
  await feed.return(undefined);
});

const activeUpdate = (seq: number) => ({ ...change(seq), status: "active" });
const expiredRun = (seq: number, resourceId = "prun-previous") => ({
  ...change(seq),
  type: "plugin.access.changed",
  status: "expired",
  resourceId,
});

it.each(["draft", "details"] as const)("shares a new %s read only on an active generation change", async (kind) => {
  const calls: Array<{ signal: AbortSignal; finish: (generation: number) => void }> = [];
  const client = createPluginClient(
    (schema, _path, init) =>
      new Promise((resolve) => {
        calls.push({
          signal: init!.signal!,
          finish: (generation) => {
            const scope = { workspaceId: "w-one", title: "Review" };
            const result =
              kind === "draft"
                ? { ...scope, draftId: "installation", revision: generation, status: "ready", files: [] }
                : {
                    installation: {
                      ...scope,
                      installationId: "installation",
                      generation,
                      status: "active",
                      digest: "a".repeat(64),
                      origin: "private",
                      actions: ["open"],
                    },
                    source: "sample",
                    agents: [],
                    history: [],
                    storedBytes: 0,
                  };
            resolve(schema.parse(result));
          },
        });
      }),
    async () =>
      eventStream({ seq: 2, events: [activeUpdate(2)], reset: false }, { seq: 3, events: [change(3)], reset: false }),
  );
  const load = () => client[kind]("w-one", "installation");
  const feed = client.events("w-one", 1, new AbortController().signal);
  const both = Promise.all([load(), load()]);
  await Promise.resolve();
  expect(calls).toHaveLength(1);
  await feed.next();
  calls[0]!.finish(1);
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  calls[1]!.finish(2);
  expect(
    (await both).map((value) => ("installation" in value ? value.installation.generation : value.revision)),
  ).toEqual([2, 2]);
  const pending = expect(load()).rejects.toMatchObject({ name: "AbortError" });
  await feed.next();
  await pending;
  expect(calls.map((call) => call.signal.aborted)).toEqual([true, false, true]);
  calls[2]!.finish(3);
  for (const [workspace, id] of [
    ["w-two", "installation"],
    ["w-one", "other"],
  ] as const) {
    const mismatch = expect(client[kind](workspace, id)).rejects.toThrow("scope_changed");
    await Promise.resolve();
    calls.at(-1)!.finish(3);
    await mismatch;
  }
  await feed.return(undefined);
});

function changingRun(...batches: unknown[]) {
  const calls: Array<{ signal: AbortSignal; finish: (result: number) => void }> = [];
  const client = createPluginClient(
    (schema, _path, init) =>
      new Promise((resolve) => {
        calls.push({
          signal: init!.signal!,
          finish: (result) =>
            resolve(
              schema.parse({
                workspaceId: "w-one",
                installationId: "installation",
                generation: 1,
                actionId: "count",
                runId: "trial",
                status: "succeeded",
                mode: "read",
                result,
              }),
            ),
        });
      }),
    async () => eventStream(...batches),
  );
  const feed = client.events("w-one", 1, new AbortController().signal);
  return { calls, client, feed };
}

it("shares one fresh run read when activation overtakes the original response", async () => {
  const { calls, client, feed } = changingRun({ seq: 2, events: [activeUpdate(2)], reset: false });
  const detached = new AbortController();
  const leaving = client.run("w-one", "trial", detached.signal);
  const interrupted = expect(leaving).rejects.toMatchObject({ name: "AbortError" });
  const results = Promise.all([client.run("w-one", "trial"), client.run("w-one", "trial")]);
  await Promise.resolve();
  expect(calls).toHaveLength(1);
  await feed.next();
  detached.abort();
  await interrupted;
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls.map((r) => r.signal.aborted)).toEqual([true, false]);
  calls[0]!.finish(11);
  calls[1]!.finish(22);
  expect((await results).map((run) => run.result)).toEqual([22, 22]);
  await feed.return(undefined);
});

it("refreshes a new run when the same activation batch expires a previous run", async () => {
  const { calls, client, feed } = changingRun({
    seq: 3,
    events: [expiredRun(2), activeUpdate(3)],
    reset: false,
  });
  const reads = Promise.allSettled([client.run("w-one", "trial"), client.run("w-one", "trial")]);
  await feed.next();
  calls[0]!.finish(11);
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  calls[1]!.finish(22);
  expect(await reads).toMatchObject([
    { status: "fulfilled", value: { result: 22 } },
    { status: "fulfilled", value: { result: 22 } },
  ]);
  await feed.return(undefined);
});

it.each([
  ["own expiry", [activeUpdate(2), expiredRun(3), expiredRun(4, "prun-other")]],
  ["workspace expiry", [activeUpdate(2), expiredRun(3, "workspace")]],
  ["unknown scope", [activeUpdate(2), expiredRun(3, "unknown")]],
  ["expiry without activation", [expiredRun(2, "prun-other")]],
  ["expiry and disable", [activeUpdate(2), expiredRun(3, "prun-other"), change(4)]],
] as const)("stops run refresh on %s", async (_, events) => {
  const { calls, client, feed } = changingRun({ seq: events.at(-1)!.seq, events, reset: false });
  const interrupted = expect(client.run("w-one", "prun-previous")).rejects.toMatchObject({ name: "AbortError" });
  await feed.next();
  await interrupted;
  expect(calls).toHaveLength(1);
  expect(calls[0]!.signal.aborted).toBe(true);
  calls[0]!.finish(11);
  await feed.return(undefined);
});

it.each(["second activation", "disabled", "revoked", "reset", "restart", "caller"] as const)(
  "stops run refresh on %s",
  async (boundary) => {
    const update = { seq: 2, events: [activeUpdate(2)], reset: false };
    const first =
      boundary === "disabled"
        ? { ...update, events: [change(2)] }
        : boundary === "revoked"
          ? {
              ...update,
              seq: 3,
              events: [activeUpdate(2), { ...change(3), type: "plugin.access.changed", status: "revoked" }],
            }
          : boundary === "reset"
            ? { seq: 0, events: [], reset: true }
            : update;
    const { calls, client, feed } = changingRun(first, { seq: 3, events: [activeUpdate(3)], reset: false });
    const caller = new AbortController();
    const interrupted = expect(client.run("w-one", "trial", caller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    await feed.next();
    if (first === update) {
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      if (boundary === "caller") caller.abort();
      else if (boundary === "restart") client.clear("process-restart");
      else await feed.next();
    }
    await interrupted;
    expect(calls).toHaveLength(first === update ? 2 : 1);
    for (const call of calls) {
      expect(call.signal.aborted).toBe(true);
      call.finish(11);
    }
    await feed.return(undefined);
  },
);

it("checks cursor order and workspace on both snapshots and streams, while accepting an explicit reset", async () => {
  for (const batch of [
    { seq: 3, reset: false, events: [change(2, "w-two")] },
    { seq: 3, reset: false, events: [change(2), change(2)] },
    { seq: 3, reset: false, events: [change(3), change(2)] },
    { seq: 3, reset: false, events: [change(1)] },
    { seq: 3, reset: false, events: [change(4)] },
    { seq: 0, reset: false, events: [] },
    { seq: 3, reset: true, events: [change(3)] },
  ]) {
    const client = createPluginClient(
      async (schema) => schema.parse(batch),
      async () => eventStream(batch),
    );
    await expect(client.changes("w-one", 1)).rejects.toThrow("Invalid plugin projection");
    await expect(client.events("w-one", 1, new AbortController().signal).next()).rejects.toThrow(
      "Invalid plugin projection",
    );
  }
  const reset = { seq: 0, reset: true, events: [] };
  const client = createPluginClient(
    async (schema) => schema.parse(reset),
    async () => eventStream(reset, { seq: 2, reset: false, events: [change(2)] }),
  );
  await expect(client.changes("w-one", 5)).resolves.toEqual(reset);
  const feed = client.events("w-one", 5, new AbortController().signal);
  expect((await feed.next()).value).toEqual(reset);
  expect((await feed.next()).value).toMatchObject({ seq: 2 });
  await feed.return(undefined);
});

it("stops all readers of a denied subscription until a new authorized snapshot", async () => {
  vi.useFakeTimers();
  try {
    const open = vi.fn(async () => {
      throw new HostRequestError(403, "forbidden", "Denied");
    });
    const client = createPluginClient(vi.fn(), open);
    const a = vi.fn(),
      b = vi.fn();
    const end = observePlugins(client, "w-one", 2, a);
    const stop = observePlugins(client, "w-one", 2, b);
    await vi.advanceTimersByTimeAsync(60000);
    expect(open).toHaveBeenCalledOnce();
    expect(a).toHaveBeenCalledExactlyOnceWith(null, true);
    expect(b).toHaveBeenCalledExactlyOnceWith(null, true);
    const next = observePlugins(client, "w-one", 3, a);
    await vi.advanceTimersByTimeAsync(10);
    expect(open).toHaveBeenCalledTimes(2);
    end();
    stop();
    next();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
