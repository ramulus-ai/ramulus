import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type PiReview, qualifyPiReview } from "@ramulus/agents/pi-review";
import { createHostClient } from "@ramulus/client";
import { PluginAction, type PluginDraft, type PluginRun, pluginReviewRole, Routes } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { createHost, type HostOptions } from "../../host.ts";
import { darwinPiReviewProcess } from "../../plugins/darwin-sandbox.ts";
import { createGithubDrafts } from "../../plugins/github-drafts.ts";
import { createMagpieReviews } from "../../plugins/magpie-review.ts";
import { createDarwinScriptRuntime, supportsDarwinRuntime } from "../../plugins/quickjs-runner.ts";
import { StaticRegistry } from "../../plugins/registry.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { reviewRuntime, reviewSource } from "../../testing/plugin-view.ts";
import { digestOf, sourceDigest } from "./build.ts";
import { builtinRankingId, PluginCatalogService } from "./catalog.ts";
import { PluginContext } from "./context.ts";
import { type PluginScriptRuntime, ScriptBudgetError, type ScriptPlan } from "./scripts.ts";
import { pluginAgentToolId } from "./service.ts";
import { StagedTests } from "./tasks.ts";

// A checkpoint starts a compiler and may run a sample in a separate process.
const waitForBuild = (check: () => Promise<unknown>) => vi.waitFor(check, { timeout: 12000 });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(options: Partial<HostOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "ramulus-plugin-flow-"));
  const home = join(root, "home");
  const git = join(root, "git");
  mkdirSync(home);
  mkdirSync(git);
  execFileSync("git", ["init", "-q"], { cwd: git });
  writeFileSync(join(git, "work.ts"), "one\ntwo\n");
  execFileSync("git", ["add", "work.ts"], { cwd: git });
  const adapter = createControlledAdapter("claude");
  const makeHost = () =>
    createHost(
      {
        home,
        host: "127.0.0.1",
        port: 0,
        dataDir: join(root, "host"),
        hostName: "Plugins",
        personalDir: join(root, "personal"),
        webDist: null,
      },
      { adapters: [adapter], probeOnStart: false, nativeSyncHome: home, ...options },
    );
  let host = makeHost();
  cleanups.push(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  let app = createApp(host);
  const fetcher: typeof fetch = (input, init) =>
    Promise.resolve(
      app.fetch(input instanceof Request ? input : new Request(input, init), {
        incoming: { socket: { remoteAddress: "127.0.0.1" } },
      }),
    );
  const baseUrl = "http://127.0.0.1:4317";
  const client = createHostClient({ baseUrl, token: host.token, fetch: fetcher });
  const ws = await client.command("workspace.add", { projectId: null, path: git, name: "fixture" });
  const workspaceId = ws.result!.workspaceId!;
  async function agent(permissionMode: "ask" | "read-only", operator = client) {
    await host.executors.refresh();
    const result = await operator.command("agent.create", {
      workspaceId,
      executor: "claude",
      model: null,
      effort: null,
      permissionMode,
      parentId: null,
      text: "Test",
      mentions: [],
    });
    return currentAgent(result.result!.agentId!);
  }
  function currentAgent(agentId: string) {
    const token = host.agentAccess.issueSessionToken(agentId);
    if (!token) throw Error("Missing native Agent session");
    return Object.assign(createHostClient({ baseUrl, agentToken: token, fetch: fetcher }), { agentId });
  }
  return {
    get host() {
      return host;
    },
    git,
    adapter,
    client,
    agent,
    currentAgent,
    browser() {
      const session = host.auth.redeem(host.auth.createPairCode()!.code)!;
      const cookie = `${host.auth.sessionCookieName}=${session}`;
      const paired = createHostClient({
        baseUrl,
        retryDelaysMs: [],
        fetch(input, init) {
          const request = new Request(input, init);
          request.headers.set("cookie", cookie);
          request.headers.set("origin", baseUrl);
          return fetcher(request);
        },
      });
      return { client: paired, api: paired.plugins!, logout: () => host.auth.logoutSession(session) };
    },
    workspaceId,
    api: client.plugins!,
    limited: (pluginViewNodes: readonly import("@ramulus/core").PluginNode["kind"][]) =>
      createHostClient({ baseUrl, token: host.token, fetch: fetcher, pluginViewNodes }),
    rawPluginRead: async (path: string) =>
      fetcher(baseUrl + path, { headers: { Authorization: `Bearer ${host.token}` } }),
    async restart(restore?: () => void) {
      await host.close();
      restore?.();
      host = makeHost();
      app = createApp(host);
    },
  };
}

it.each(["complete", "revoke", "narrow"] as const)(
  "retires delegated views, selections and streams when parent authority changes (%s)",
  async (change) => {
    const { host, workspaceId, agent, adapter } = await fixture();
    const parent = await agent("ask");
    const parentSession = await adapter.waitForSend(1);
    const child = await agent("ask");
    const childSession = await adapter.waitForSend(2);
    expect(
      (await parent.command("agent.send", { agentId: child.agentId, mode: "queue", text: "Review", mentions: [] }))
        .status,
    ).toBe("accepted");
    childSession.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(childSession.sent).toHaveLength(2), { timeout: 5000 });
    const api = child.plugins!;
    const scope = { workspaceId, installationId: builtinRankingId, generation: 1, actionId: "open" };
    const selected = await child.command("plugin.selection", { ...scope, paths: ["work.ts"] });
    expect(selected.status).toBe("accepted");
    const invoked = await child.command("plugin.invoke", { ...scope, resourceRefs: [], input: {} });
    const runId = invoked.result!.runId!;
    await vi.waitFor(async () => expect((await api.run(workspaceId, runId)).status).toBe("succeeded"), {
      timeout: 5000,
    });
    const stop = vi.fn();
    const observed = host.pluginService.watchSource(`agent:${child.agentId}`, workspaceId, stop);
    const resources = () => host.pluginService.activeResources();
    try {
      expect(observed.active()).toBe(true);
      expect(resources()).toMatchObject({ views: 1, selections: 1, sourceWatches: 2 });
      if (change === "complete") parentSession.emit({ type: "turn.done", status: "completed", message: null });
      else if (change === "revoke") host.agentAccess.revokeSession(parent.agentId);
      else
        host.repo.write(() =>
          host.repo.saveAgent({ ...host.repo.agent(parent.agentId)!, permissionMode: "read-only" }),
        );
      await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
      expect(observed.active()).toBe(false);
      expect(resources()).toMatchObject({
        views: 0,
        selections: 0,
        sourceWatches: 0,
        expiryTimers: 0,
        jobs: 0,
        leases: 0,
      });
      expect(await child.getReceipt!(invoked.commandId)).toBeNull();
      expect(await child.getReceipt!(selected.commandId)).toBeNull();
      await expect(api.run(workspaceId, runId)).rejects.toThrow();
      if (change === "complete") {
        expect(host.agentAccess.liveSessionId(parent.agentId)).toBeTruthy();
        await expect(api.list(workspaceId)).rejects.toThrow();
      }
    } finally {
      observed.close();
    }
  },
  20000,
);

async function turnHook(attached = false) {
  const f = await fixture();
  const { api, workspaceId, client, adapter } = f;
  let hookId: string | undefined;
  if (attached) {
    const added = await client.command("library.add", {
      resource: {
        kind: "hook",
        event: "turn-end",
        name: "Review",
        command: "echo native-only",
        matcher: "",
        timeout: 5,
      },
    });
    hookId = added.result!.entryId!;
    const enabled = await client.command("library.target", {
      entryId: hookId,
      target: { workspaceId, executor: "claude" },
      enabled: true,
      revision: 1,
    });
    expect(enabled.status).toBe("accepted");
  }
  const author = await f.agent("ask");
  const { agentId } = author;
  const turn = () => f.host.repo.latestTurn(agentId)!;
  const session = await adapter.waitForSend(1);
  const request = {
    agentId,
    ...(hookId ? { hookId } : {}),
    installationId: builtinRankingId,
    actionId: "count",
    input: { staged: true },
    maxRuns: 2,
    hours: 1,
  };
  const review = () => api.reviewTurnHook(workspaceId, request);
  const approve = (r: { handle: string; requestDigest: string }) =>
    client.command("plugin.hook.approve", { workspaceId, handle: r.handle, requestDigest: r.requestDigest });
  const list = () => api.turnHooks(workspaceId);
  async function finish(status: "completed" | "failed" = "completed") {
    const active = turn();
    expect(active.status).toBe("running");
    adapter.sessions.at(-1)!.emit({ type: "turn.done", status, message: null });
    await vi.waitFor(() => expect(turn().status).toBe(status));
    return active.id;
  }
  async function start(sender = client) {
    const id = turn().id;
    const text = `Review ${id}`;
    const result = await sender.command("agent.send", { agentId, mode: "queue", text, mentions: [] });
    expect(result.status).toBe("accepted");
    await vi.waitFor(() => {
      expect(turn().id).not.toBe(id);
      expect(adapter.sessions.at(-1)?.sent.at(-1)?.text).toBe(text);
    });
  }
  return {
    f,
    workspaceId,
    api,
    client,
    session,
    hookId,
    author,
    agentId,
    request,
    review,
    approve,
    list,
    start,
    finish,
  };
}

it("binds a turn-end plugin hook to successful new local turns without forwarding conversation data", async () => {
  const { f, workspaceId, api, author, client, request, review, approve, list, start, finish } = await turnHook();
  expect((await api.capabilities()).features).toContain("turn-end-v1");
  const browser = f.browser();
  expect((await browser.api.capabilities()).features).not.toContain("turn-end-v1");
  await expect(browser.api.reviewTurnHook(workspaceId, request)).rejects.toThrow();
  await expect(author.plugins!.turnHooks(workspaceId)).rejects.toThrow();
  const r = await review();
  expect(r).toMatchObject({ ...request, trigger: "turn-end", executor: "claude", lifetime: "host-session" });
  const params = { workspaceId, handle: r.handle, requestDigest: r.requestDigest };
  await expect(author.command("plugin.hook.approve", params)).rejects.toMatchObject({ code: "human_only" });
  expect((await client.command("plugin.automation.approve", params)).status).toBe("rejected");
  const approved = await approve(r);
  expect(approved.status).toBe("accepted");
  expect((await approve(r)).status).toBe("rejected");
  await finish();
  await start(browser.client);
  await finish();
  await start();
  await finish("failed");
  expect(await list()).toMatchObject([{ remaining: 2, last: null }]);
  await start();
  const turnId = await finish();
  f.host.pluginService.automations.turnEnded(request.agentId, turnId);
  const [row] = await list();
  expect(row).toMatchObject({ status: "armed", remaining: 1, last: { turnId } });
  await vi.waitFor(async () =>
    expect(await api.run(workspaceId, row!.last!.runId)).toMatchObject({
      status: "succeeded",
      result: { total: 1 },
    }),
  );
  expect(JSON.stringify(row)).not.toContain("Review ");
  await expect(author.plugins!.run(workspaceId, row!.last!.runId)).rejects.toThrow();
  await start();
  const second = await finish();
  await start();
  await finish();
  expect(await list()).toMatchObject([{ status: "spent", remaining: 0, last: { turnId: second } }]);
  expect(f.host.repo.plugins.records("run", workspaceId)).toHaveLength(2);
  expect(await api.automations(workspaceId)).toEqual([]);
  await f.restart();
  expect(await client.getReceipt!(approved.commandId)).toMatchObject({ status: "accepted" });
  expect(await list()).toMatchObject([{ status: "paused" }]);
}, 20000);

it.each(["revoke", "archive", "library"] as const)(
  "retires pending turn-end plugin hook reads on %s",
  async (change) => {
    const { f, client, api, agentId, workspaceId, hookId, review, approve, list, start, finish } = await turnHook(
      change === "library",
    );
    await finish();
    const r = await review();
    if (hookId) {
      expect(r).toMatchObject({ hookId, hookRevision: 2, entryRevision: 2 });
      expect(JSON.stringify(r)).not.toContain("native-only");
    }
    const authorizationId = (await approve(r)).result!.authorizationId!;
    let signal: AbortSignal | undefined;
    let complete: () => void = () => {};
    f.host.bindPluginWorkspace({
      readChanges: (_root, active) =>
        new Promise((resolve) => {
          signal = active;
          complete = () => resolve({ branch: "test", files: [] });
        }),
      stagedPluginFile: vi.fn(),
      applyStagedEdit: vi.fn(),
    });
    await start();
    await finish();
    const [row] = await list();
    expect(row).toMatchObject({ remaining: 1 });
    expect(signal?.aborted).toBe(false);
    if (change === "revoke") {
      expect((await client.command("plugin.hook.revoke", { workspaceId, authorizationId })).status).toBe("accepted");
    } else if (change === "archive") {
      expect((await client.command("agent.archive", { agentId, archived: true })).status).toBe("accepted");
      expect((await client.command("agent.archive", { agentId, archived: false })).status).toBe("accepted");
    } else {
      const stale = await review();
      for (const disabled of [true, false])
        expect((await client.command("library.setDisabled", { entryId: hookId!, disabled })).status).toBe("accepted");
      expect((await approve(stale)).status).toBe("rejected");
    }
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    complete();
    await new Promise<void>((done) => setImmediate(done));
    expect((await api.run(workspaceId, row!.last!.runId)).status).toBe("cancelled");
    expect(await list()).toMatchObject(change === "revoke" ? [] : [{ status: "paused", remaining: 1 }]);
    expect(f.host.pluginService.activeResources()).toMatchObject({ jobs: 0, views: 0 });
  },
);

async function scheduledAction(pluginScripts?: PluginScriptRuntime) {
  let time = Date.UTC(2026, 10, 30, 8, 1);
  const now = () => time;
  const f = await fixture({ scheduling: { now }, runtime: { now }, ...(pluginScripts ? { pluginScripts } : {}) });
  const { client, workspaceId, agent, adapter, api } = f;
  const author = await agent("ask");
  const { agentId } = author;
  (await adapter.waitForSend(1)).emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(f.host.repo.agent(agentId)?.state).toBe("idle"));
  const scheduled = await client.command("schedule.create", {
    workspaceId,
    enabled: true,
    spec: {
      title: "Hourly review",
      timeZone: "UTC",
      cadence: { kind: "hourly", minute: 0 },
      missedPolicy: "skip",
      target: { kind: "agent", agentId, text: "Scheduled review" },
    },
  });
  const scheduleId = scheduled.result!.scheduleId!;
  const request = {
    scheduleId,
    installationId: builtinRankingId,
    actionId: "count",
    input: { staged: true },
    hours: 6,
    maxRuns: 2,
  };
  const review = () => api.reviewAutomation(workspaceId, request);
  const approve = ({ handle, requestDigest }: { handle: string; requestDigest: string }) =>
    client.command("plugin.automation.approve", { workspaceId, handle, requestDigest });
  const list = () => api.automations(workspaceId);
  const at = (hour: number) => {
    time = Date.UTC(2026, 10, 30, hour);
  };
  async function finish(
    hour: number,
    status: "completed" | "failed" = "completed",
    manual = false,
    beforeFinish?: () => Promise<void>,
  ) {
    const previous = f.host.repo.latestTurn(agentId)?.id;
    if (manual) expect((await client.command("schedule.run", { scheduleId, revision: 1 })).status).toBe("accepted");
    else {
      at(hour);
      f.host.scheduler.tick();
    }
    await vi.waitFor(
      () => {
        expect(f.host.repo.latestTurn(agentId)?.id).not.toBe(previous);
        expect(f.host.repo.latestTurn(agentId)?.origin).toBe("schedule");
        expect(adapter.sessions.at(-1)?.sent.at(-1)?.text).toContain("Scheduled review");
      },
      { timeout: 5000 },
    );
    const turn = f.host.repo.latestTurn(agentId)!;
    const runId = f.host.scheduler.runRecordForTurn(turn.id)!.run.id;
    await beforeFinish?.();
    adapter.sessions.at(-1)!.emit({ type: "turn.done", status, message: null });
    await vi.waitFor(() => expect(f.host.scheduler.getRun(runId)?.status).toBe(status));
    return runId;
  }
  return { f, client, api, workspaceId, author, scheduleId, request, review, approve, list, at, finish };
}

it("binds a scheduled action to a human decision and charges only one run per successful automatic occurrence", async () => {
  const { f, client, api, workspaceId, author, review, approve, list, finish, request } = await scheduledAction();
  expect((await api.capabilities()).features).toContain("schedule-success-v1");
  expect(await list()).toEqual([]);
  const first = await review();
  expect(first).toMatchObject({
    ...request,
    workspaceId,
    generation: 1,
    scheduleRevision: 1,
    trigger: "automatic-success",
    lifetime: "host-session",
  });
  const second = await review();
  expect((await approve({ ...first, requestDigest: second.requestDigest })).status).toBe("rejected");
  await expect(author.plugins!.reviewAutomation(workspaceId, request)).rejects.toThrow();
  await expect(author.plugins!.automations(workspaceId)).rejects.toThrow();
  const params = { workspaceId, handle: second.handle, requestDigest: second.requestDigest };
  await expect(author.command("plugin.automation.approve", params)).rejects.toMatchObject({ code: "human_only" });
  expect((await author.plugins!.capabilities()).features).not.toContain("schedule-success-v1");
  expect((await f.browser().api.capabilities()).features).not.toContain("schedule-success-v1");
  expect((await f.browser().client.command("plugin.automation.approve", params)).status).toBe("rejected");
  expect((await approve(second)).status).toBe("accepted");
  expect((await approve(second)).status).toBe("rejected");
  expect((await approve(first)).status).toBe("rejected");
  await finish(8, "completed", true);
  await finish(9, "failed");
  expect(await list()).toMatchObject([{ status: "armed", remaining: 2, last: null }]);
  const workRunId = await finish(10);
  f.host.pluginService.automations.completed(workRunId);
  const row = (await list())[0]!;
  expect(row).toMatchObject({ status: "armed", remaining: 1, last: { workRunId } });
  const runId = row.last!.runId;
  await vi.waitFor(async () =>
    expect(await api.run(workspaceId, runId)).toMatchObject({ status: "succeeded", result: { total: 1 } }),
  );
  await expect(author.plugins!.run(workspaceId, runId)).rejects.toThrow();
  const next = await finish(11);
  await finish(12);
  expect(await list()).toMatchObject([{ status: "spent", remaining: 0, last: { workRunId: next } }]);
  expect(f.host.repo.plugins.records("run", workspaceId)).toHaveLength(2);
  expect(
    (await client.command("plugin.automation.revoke", { workspaceId, authorizationId: row.authorizationId })).status,
  ).toBe("accepted");
  expect(await list()).toEqual([]);
});

it("pauses a scheduled action across changes, disallows retroactive delivery and never restores a prior Host lease", async () => {
  const { f, client, api, workspaceId, scheduleId, request, review, approve, list, finish, at } =
    await scheduledAction();
  for (const invalid of [
    { maxRuns: 0 },
    { hours: 169 },
    { input: { staged: "yes" } },
    { scheduleId: "s-unknown" },
    { actionId: "unknown" },
  ])
    await expect(api.reviewAutomation(workspaceId, { ...request, ...invalid } as typeof request)).rejects.toThrow();
  const old = await review();
  at(9);
  expect((await approve(old)).status).toBe("rejected");
  await finish(9, "completed", false, async () => {
    expect((await approve(await review())).status).toBe("accepted");
  });
  expect(await list()).toMatchObject([{ status: "armed", last: null }]);
  const changed = await review();
  expect((await client.command("schedule.setExecution", { scheduleId, revision: 1, allowed: false })).status).toBe(
    "accepted",
  );
  expect((await client.command("schedule.setExecution", { scheduleId, revision: 2, allowed: true })).status).toBe(
    "accepted",
  );
  expect((await approve(changed)).status).toBe("rejected");
  expect(await list()).toMatchObject([{ status: "paused" }]);
  await finish(10);
  expect(f.host.repo.plugins.records("run", workspaceId)).toHaveLength(0);
  const renewed = await approve(await review());
  expect(renewed.status).toBe("accepted");
  await f.restart();
  expect(await list()).toMatchObject([{ status: "paused", remaining: 2 }]);
  expect(await client.getReceipt!(renewed.commandId)).toMatchObject({ status: "accepted" });
  expect(await list()).toMatchObject([{ status: "paused", remaining: 2 }]);
});

it.each(["schedule", "plugin", "safety", "revoke", "replacement"] as const)(
  "cancels the scheduled action while its workspace read is pending (%s)",
  async (change) => {
    const { f, workspaceId, scheduleId, client, api, approve, review, list, finish } = await scheduledAction();
    let signal: AbortSignal | undefined;
    let complete: () => void = () => {};
    f.host.bindPluginWorkspace({
      readChanges: (_root, active) =>
        new Promise((resolve) => {
          signal = active;
          complete = () => resolve({ branch: "test", files: [] });
        }),
      stagedPluginFile: vi.fn(),
      applyStagedEdit: vi.fn(),
    });
    const original = (await approve(await review())).result!.authorizationId!;
    await finish(9);
    const active = (await list())[0]!;
    expect(active.remaining).toBe(1);
    expect(signal?.aborted).toBe(false);
    const id = active.last!.runId;
    expect((await api.run(workspaceId, id)).status).toBe("running");
    const receipt =
      change === "schedule"
        ? await client.command("schedule.enable", { scheduleId, revision: 1, enabled: false })
        : change === "plugin"
          ? await client.command("plugin.disable", {
              workspaceId,
              installationId: builtinRankingId,
              expectedGeneration: 1,
            })
          : change === "safety"
            ? await client.command("plugin.safeMode", { workspaceId, enabled: true, expectedRevision: 0 })
            : change === "replacement"
              ? await approve(await review())
              : await client.command("plugin.automation.revoke", { workspaceId, authorizationId: original });
    expect(receipt.status).toBe("accepted");
    expect(signal?.aborted).toBe(true);
    complete();
    await new Promise<void>((done) => setImmediate(done));
    const run = await api.run(workspaceId, id);
    expect(run.status).toBe("cancelled");
    expect(run.result).toBeUndefined();
    expect(f.host.pluginService.activeResources()).toMatchObject({ jobs: 0, views: 0 });
    if (change === "replacement") {
      expect(
        (await client.command("plugin.automation.revoke", { workspaceId, authorizationId: original })).status,
      ).toBe("rejected");
      expect(await list()).toMatchObject([{ remaining: 2, status: "armed", last: null }]);
    } else if (change === "revoke") expect(await list()).toEqual([]);
    else expect(await list()).toMatchObject([{ remaining: 1, status: "paused" }]);
  },
);

it.runIf(supportsDarwinRuntime())(
  "runs a private script on a schedule without interactive grants or retaining it through uninstall",
  async () => {
    const { f, author, workspaceId, client, request, approve, api, finish, list } = await scheduledAction(
      createDarwinScriptRuntime(),
    );
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Daily report" })).result!
      .draftId!;
    const source = privateView;
    const { blobId } = await api.upload(workspaceId, draftId, source);
    const checked = await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    expect(checked.status).toBe("accepted");
    await vi.waitFor(
      async () => {
        const state = await api.draft(workspaceId, draftId);
        if (state.status === "failed") throw Error(JSON.stringify(state));
        expect(state.status).toBe("ready");
      },
      {
        timeout: 12000,
      },
    );
    const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
    const p = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      revision: 1,
      digest,
      requestedActions: ["open", "count"],
    });
    const scope = { workspaceId, digest, expectedGeneration: 0 };
    const op = await client.command("plugin.prepare", { ...scope, proposalId: p.result!.proposalId! });
    expect((await client.command("plugin.activate", { ...scope, operationId: op.result!.operationId! })).status).toBe(
      "accepted",
    );
    const target = {
      ...request,
      installationId: draftId,
      actionId: "count",
      input: request.input,
    };
    await expect(api.reviewAutomation(workspaceId, { ...target, actionId: "open", input: {} })).rejects.toThrow();
    const decision = await api.reviewAutomation(workspaceId, target);
    expect(decision).toMatchObject({ digest, entry: "script", origin: "private" });
    expect((await approve(decision)).status).toBe("accepted");
    await finish(9);
    const runId = (await list())[0]!.last!.runId;
    await vi.waitFor(
      async () => {
        const outcome = await api.run(workspaceId, runId);
        expect(outcome.status).toBe("succeeded");
        expect(outcome.frame).toBeUndefined();
        expect(outcome.result).toMatchObject({ total: 1 });
      },
      { timeout: 8000 },
    );
    const badge = { workspaceId, installationId: draftId, expectedGeneration: 1 };
    const old = await api.reviewAutomation(workspaceId, target);
    expect((await client.command("plugin.disable", badge)).status).toBe("accepted");
    expect((await client.command("plugin.enable", { ...badge, expectedGeneration: 2 })).status).toBe("accepted");
    expect((await approve(old)).status).toBe("rejected");
    expect(await list()).toMatchObject([{ status: "paused", remaining: 1 }]);
    await finish(10);
    expect((await list())[0]?.last?.runId).toBe(runId);

    // A backup can contain an active subscription and an unrelated one.
    // Replaying the uninstall must retire only the former, even if data was kept.
    expect((await approve(await api.reviewAutomation(workspaceId, target))).status).toBe("accepted");
    const other = await client.command("schedule.create", {
      workspaceId,
      enabled: true,
      spec: {
        title: "Independent review",
        timeZone: "UTC",
        cadence: { kind: "hourly", minute: 30 },
        missedPolicy: "skip",
        target: { kind: "agent", agentId: author.agentId, text: "Independent" },
      },
    });
    const neighbor = { ...request, scheduleId: other.result!.scheduleId! };
    expect((await approve(await api.reviewAutomation(workspaceId, neighbor))).status).toBe("accepted");
    expect(await list()).toHaveLength(2);
    const original = f.host.repo.db.name;
    const backup = join(dirname(f.git), "scheduled.db");
    await f.host.repo.db.backup(backup);
    expect(
      (await client.command("plugin.uninstall", { ...badge, expectedGeneration: 3, deleteData: true })).status,
    ).toBe("accepted");
    expect(await list()).toMatchObject([{ ...neighbor, status: "armed" }]);
    await f.restart(() => copyFileSync(backup, original));
    expect(await list()).toMatchObject([{ ...neighbor, status: "paused" }]);
    await expect(api.details(workspaceId, draftId)).rejects.toThrow();
    await f.restart();
    expect(await list()).toMatchObject([{ ...neighbor, status: "paused" }]);
  },
  30000,
);

it("keeps an expired scheduled action paused on clock reversal and removes its record with the plan", async () => {
  const { client, workspaceId, scheduleId, review, approve, list, at, finish, f } = await scheduledAction();
  expect((await approve(await review())).status).toBe("accepted");
  at(15);
  expect(await list()).toMatchObject([{ status: "expired" }]);
  at(9);
  expect(await list()).toMatchObject([{ status: "paused" }]);
  await finish(9);
  expect(f.host.repo.plugins.records("run", workspaceId)).toHaveLength(0);
  expect((await approve(await review())).status).toBe("accepted");
  expect((await client.command("schedule.remove", { scheduleId, revision: 1 })).status).toBe("accepted");
  expect(await list()).toEqual([]);
});

it("retires interactive plugin access during scheduled work and restores it only on a new interactive turn", async () => {
  let time = Date.UTC(2026, 10, 30, 8, 1);
  const { host, workspaceId, client, agent, currentAgent, adapter } = await fixture({
    scheduling: { now: () => time },
  });
  const author = await agent("ask");
  const { agentId } = author;
  const interactive = await adapter.waitForSend(1);
  const draft = await author.command("plugin.draft.create", { workspaceId, title: "Interactive only" });
  const draftId = draft.result!.draftId!;
  const scope = { workspaceId, installationId: builtinRankingId, generation: 1, actionId: "open" };
  const selected = await author.command("plugin.selection", { ...scope, paths: ["work.ts"] });
  expect(selected.status).toBe("accepted");
  interactive.emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(host.repo.agent(agentId)?.state).toBe("idle"));
  const scheduled = await client.command("schedule.create", {
    workspaceId,
    enabled: true,
    spec: {
      title: "Hourly review",
      timeZone: "UTC",
      cadence: { kind: "hourly", minute: 0 },
      missedPolicy: "skip",
      target: { kind: "agent", agentId, text: "Scheduled review" },
    },
  });
  expect(scheduled.status).toBe("accepted");
  time = Date.UTC(2026, 10, 30, 9);
  host.scheduler.tick();
  await vi.waitFor(() => expect(host.repo.latestTurn(agentId)?.origin).toBe("schedule"));
  const session = await vi.waitFor(
    () => {
      const active = adapter.sessions.at(-1)!;
      expect(active.sent.at(-1)?.text).toContain("Scheduled review");
      return active;
    },
    { timeout: 5000 },
  );
  await vi.waitFor(() =>
    expect(host.pluginService.activeResources()).toMatchObject({ selections: 0, sourceWatches: 0 }),
  );
  const background = currentAgent(agentId);
  await expect(background.plugins!.list(workspaceId)).rejects.toThrow();
  await expect(background.plugins!.draft(workspaceId, draftId)).rejects.toThrow();
  expect(await background.getReceipt!(draft.commandId)).toBeNull();
  const invoke = { ...scope, input: {}, resourceRefs: [] };
  expect((await background.command("plugin.invoke", invoke)).error?.code).toBe("permission_denied");
  expect(host.pluginService.activeResources()).toMatchObject({ views: 0, jobs: 0 });
  session.emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(host.repo.agent(agentId)?.state).toBe("idle"));
  expect(
    (await client.command("agent.send", { agentId, text: "Back to editing", mode: "queue", mentions: [] })).status,
  ).toBe("accepted");
  const resumed = currentAgent(agentId);
  expect((await resumed.plugins!.draft(workspaceId, draftId)).draftId).toBe(draftId);
  expect(
    (await resumed.command("plugin.invoke", { ...invoke, resourceRefs: [selected.result!.handle!] })).error?.code,
  ).toBe("scope_changed");
  const fresh = await resumed.command("plugin.invoke", invoke);
  expect(fresh.status).toBe("accepted");
  await vi.waitFor(
    async () => expect((await resumed.plugins!.run(workspaceId, fresh.result!.runId!)).status).toBe("succeeded"),
    { timeout: 5000 },
  );
}, 20000);

it("separates repeat delegations from the same Agent and keeps direct editing continuous", async () => {
  const { workspaceId, agent, adapter, client, api: operator } = await fixture({ pluginScripts: reviewRuntime() });
  const parent = await agent("ask");
  const upstream = await adapter.waitForSend(1);
  const child = await agent("ask");
  const worker = await adapter.waitForSend(2);
  const api = child.plugins!;
  const next = async (sender: typeof client, agentId: string, session: typeof worker) => {
    const count = session.sent.length;
    const response = await sender.command("agent.send", { agentId, mode: "queue", text: "Continue", mentions: [] });
    expect(response.status).toBe("accepted");
    session.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(session.sent).toHaveLength(count + 1), { timeout: 5000 });
  };
  const ids = async () => (await api.drafts(workspaceId)).items.map((d) => d.draftId);
  const direct = (await child.command("plugin.draft.create", { workspaceId, title: "Original" })).result!.draftId!;
  await next(parent, child.agentId, worker);
  const created = await child.command("plugin.draft.create", { workspaceId, title: "Delegated" });
  expect(created.status).toBe("accepted");
  const draftId = created.result!.draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, reviewSource("Delegated"));
  const checkpoint = await child.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  expect(checkpoint.status).toBe("accepted");
  await vi.waitFor(async () => expect((await api.draft(workspaceId, draftId)).previewRevision).toBe(1), {
    timeout: 5000,
  });
  const runId = (await api.draft(workspaceId, draftId)).runId!;
  expect((await api.run(workspaceId, runId)).frame).toBeTruthy();
  await next(parent, child.agentId, worker);
  expect(await ids()).toEqual([draftId]);
  expect((await api.editingBase(workspaceId, draftId)).revision).toBe(1);
  expect(await child.getReceipt!(created.commandId)).toBeNull();
  await next(client, parent.agentId, upstream);
  await expect(api.drafts(workspaceId)).rejects.toThrow();
  await next(parent, child.agentId, worker);
  const hidden = async () => {
    expect((await api.activity(workspaceId, child.agentId)).draft).toBeNull();
    await expect(api.draft(workspaceId, draftId)).rejects.toThrow();
    await expect(api.editingBase(workspaceId, draftId)).rejects.toThrow();
    await expect(api.run(workspaceId, runId)).rejects.toThrow();
    const ids = (await api.changes(workspaceId, 0)).events.map((e) => e.resourceId);
    expect(ids).not.toContain(draftId);
    expect(ids).not.toContain(runId);
    expect(
      (await child.command("plugin.draft.fork", { workspaceId, draftId, revision: 1, title: "Copy" })).error?.code,
    ).toBe("not_found");
    expect((await operator.activity(workspaceId, child.agentId)).draft?.draftId).toBe(draftId);
  };
  expect(await ids()).toEqual([]);
  await hidden();
  await next(client, child.agentId, worker);
  expect(await ids()).toEqual([direct]);
  await hidden();
  const copy = await client.command("plugin.draft.fork", { workspaceId, draftId, revision: 1, title: "Reviewed" });
  expect(copy.status).toBe("accepted");
  expect((await operator.draft(workspaceId, copy.result!.draftId!)).revision).toBe(1);
}, 30000);

it("limits delegated input to common installations, scoped drafts and a live upstream turn", async () => {
  const { host, workspaceId, agent, adapter, client } = await fixture({ pluginScripts: reviewRuntime() });
  const parent = await agent("ask");
  await adapter.waitForSend(1);
  const worker = await agent("ask");
  const active = await adapter.waitForSend(2);
  const api = worker.plugins!;
  const old = await worker.command("plugin.draft.create", { workspaceId, title: "Private" });
  const draftId = old.result!.draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, reviewSource("Tests"));
  await worker.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  await vi.waitFor(async () => expect((await api.draft(workspaceId, draftId)).previewRevision).toBe(1), {
    timeout: 5000,
  });
  const { previewDigest, runId } = await api.draft(workspaceId, draftId);
  const proposal = await worker.command("plugin.propose", {
    workspaceId,
    draftId,
    digest: previewDigest!,
    revision: 1,
    requestedActions: ["open"],
  });
  const approval = { workspaceId, digest: previewDigest!, expectedGeneration: 0 };
  const op = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
  expect((await client.command("plugin.activate", { ...approval, operationId: op.result!.operationId! })).status).toBe(
    "accepted",
  );
  expect((await api.list(workspaceId)).items.map((i) => i.installationId)).toContain(draftId);
  const submission = await parent.command("agent.send", {
    agentId: worker.agentId,
    mode: "queue",
    text: "New task",
    mentions: [],
  });
  expect(submission.status).toBe("accepted");
  active.emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(active.sent).toHaveLength(2), { timeout: 5000 });
  expect((await api.list(workspaceId)).items.map((i) => i.installationId)).toEqual([builtinRankingId]);
  expect((await api.drafts(workspaceId)).items).toEqual([]);
  await expect(api.draft(workspaceId, draftId)).rejects.toThrow();
  await expect(api.editingBase(workspaceId, draftId)).rejects.toThrow();
  await expect(api.proposal(workspaceId, proposal.result!.proposalId!)).rejects.toThrow();
  await expect(api.describe(workspaceId, draftId, "open")).rejects.toThrow();
  await expect(api.run(workspaceId, runId!)).rejects.toThrow();
  expect((await worker.command("plugin.cancel", { workspaceId, runId: runId! })).error?.code).toBe("not_found");
  expect(await worker.getReceipt!(old.commandId)).toBeNull();
  const draft = await worker.command("plugin.draft.create", { workspaceId, title: "Scoped" });
  expect(draft.status).toBe("accepted");
  const own = draft.result!.draftId!;
  expect((await api.drafts(workspaceId)).items.map((d) => d.draftId)).toEqual([own]);
  const events = (await api.changes(workspaceId, 0)).events.map((e) => e.resourceId);
  expect(events).toContain(own);
  expect(events).not.toContain(draftId);
  expect(events).not.toContain(runId);
  const parentRecord = host.repo.agent(parent.agentId)!;
  host.repo.write(() => host.repo.saveAgent({ ...parentRecord, permissionMode: "read-only" }));
  expect((await worker.command("plugin.draft.create", { workspaceId, title: "No" })).error?.code).toBe(
    "permission_denied",
  );
  expect(await worker.getReceipt!(draft.commandId)).toBeNull();
  host.agentAccess.revokeSession(parent.agentId);
  await expect(api.list(workspaceId)).rejects.toThrow();
  expect(host.agentAccess.issueSessionToken(parent.agentId)).toBeTruthy();
  await expect(api.draft(workspaceId, own)).rejects.toThrow();
}, 20000);

it("releases only the invoking session's frame and preserves the completed receipt", async () => {
  const { workspaceId, client, api, agent } = await fixture();
  const other = await agent("ask");
  const args = {
    workspaceId,
    installationId: builtinRankingId,
    generation: 1,
    actionId: "open",
    input: {},
    resourceRefs: [],
  };
  const start = await client.command("plugin.invoke", args);
  const runId = start.result!.runId!;
  const lease = start.result!.viewLease!;
  const scope = { workspaceId, runId, lease };
  const second = (await client.command("plugin.invoke", args)).result!;
  const read = () => api.run(workspaceId, runId);
  await vi.waitFor(async () => expect((await read()).frame).toBeTruthy(), { timeout: 8000 });
  const frame = (await read()).frame!;
  if (frame.root.kind !== "panel" || frame.root.children[0]?.kind !== "toggle") throw Error();
  expect((await other.command("plugin.view.release", scope)).status).toBe("rejected");
  expect((await client.command("plugin.view.release", { ...scope, lease: second.viewLease! })).status).toBe("rejected");
  expect((await read()).frame).toEqual(frame);
  const released = await client.command("plugin.view.release", scope);
  expect(released.status).toBe("accepted");
  expect(await client.command("plugin.view.release", scope, released.commandId)).toEqual(released);
  const tracing = async () =>
    (await api.details(workspaceId, builtinRankingId)).recent?.find((r) => r.runId === runId)?.trace;
  const trace = await tracing();
  expect(trace?.release).toMatch(/^[a-f0-9]{24}$/);
  expect(trace?.firstResultMs).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(trace)).not.toContain(released.commandId);
  expect(JSON.stringify(trace)).not.toContain(lease);
  expect((await client.command("plugin.view.release", scope)).status).toBe("accepted");
  expect(await tracing()).toEqual(trace);
  expect(
    (
      await client.command("plugin.input", {
        workspaceId,
        instance: runId,
        generation: 1,
        revision: 1,
        event: frame.root.children[0].event,
        value: true,
      })
    ).error?.code,
  ).toBe("stale_frame");
  expect(await read()).toMatchObject({ status: "succeeded", diagnostic: { code: "stale_frame" } });
  expect((await read()).frame).toBeUndefined();
  expect(await client.command("plugin.invoke", args, start.commandId)).toEqual(start);
  await vi.waitFor(async () => expect((await api.run(workspaceId, second.runId!)).frame).toBeTruthy(), {
    timeout: 8000,
  });
  expect((await api.details(workspaceId, builtinRankingId)).recent?.find((r) => r.runId === runId)?.status).toBe(
    "succeeded",
  );
});

it("routes an actual Git read through the SDK, binds receipts, refuses stale callbacks and invalidates disabled views", async () => {
  const { workspaceId, client, api } = await fixture();
  const catalog = await api.list(workspaceId);
  expect(catalog.items).toMatchObject([{ installationId: builtinRankingId, actions: ["open", "count"] }]);
  const args = {
    workspaceId,
    installationId: builtinRankingId,
    generation: 1,
    actionId: "open",
    input: {},
    resourceRefs: [],
  };
  const receipt = await client.command("plugin.invoke", args, "command-plugin-open");
  expect(receipt.status).toBe("accepted");
  expect(await client.command("plugin.invoke", args, receipt.commandId)).toEqual(receipt);
  expect(await client.getReceipt!(receipt.commandId)).toEqual(receipt);
  expect((await client.command("plugin.invoke", { ...args, actionId: "count" }, receipt.commandId)).status).toBe(
    "rejected",
  );
  const runId = receipt.result!.runId!;
  const load = () => api.run(workspaceId, runId);
  await vi.waitFor(async () => expect((await load()).status).toBe("succeeded"), { timeout: 8000 });
  const run = await load();
  expect(run.result).toMatchObject({ rows: [{ path: "work.ts", lines: 2, area: "staged" }] });
  const frame = run.frame!;
  const control = frame.root.kind === "panel" && frame.root.children[0];
  if (!control || control.kind !== "toggle") throw new Error("Expected a toggle");
  const input = {
    workspaceId,
    instance: frame.instance,
    generation: frame.generation,
    revision: frame.revision,
    event: control.event,
    value: true,
  };
  const accepted = await client.command("plugin.input", input);
  expect(accepted.status).toBe("accepted");
  expect(await client.command("plugin.input", input, accepted.commandId)).toEqual(accepted);
  expect((await client.command("plugin.input", input)).error?.code).toBe("stale_frame");
  expect((await load()).frame?.revision).toBe(2);
  const disabled = await client.command("plugin.disable", {
    workspaceId,
    installationId: builtinRankingId,
    expectedGeneration: 1,
  });
  expect(disabled.result?.generation).toBe("2");
  expect((await load()).frame).toBeUndefined();
  expect((await client.command("plugin.invoke", args)).error?.code).toBe("generation_conflict");
  const changes = await api.changes(workspaceId, catalog.seq);
  expect(changes.events.at(-1)).toMatchObject({ type: "plugin.installation.changed", status: "disabled", revision: 2 });
  expect((await api.changes(workspaceId, changes.seq)).events).toEqual([]);
  expect((await api.changes(workspaceId, changes.seq + 100)).reset).toBe(true);
}, 20000);

it("reviews a complete directory before replacing one file and rejects stale packages without partial writes", async () => {
  const { api, client, workspaceId } = await fixture();
  const { pluginSingleSource, pluginDirectorySource } = await import("@ramulus/core");
  const hash = async (text: string) => digestOf(text);
  const old = await pluginSingleSource("notes.ts", "export const n=1", hash);
  const next = await pluginDirectorySource(
    "notes",
    [
      { path: "plugin.ts", source: 'import "./value.js"' },
      { path: "value.js", source: "export const n=2" },
      ...Array.from({ length: 30 }, (_, n) => ({ path: `data/${n}.json`, source: "[]" })),
    ],
    hash,
  );
  const prepare = (pkg: typeof old) => api.prepareSource(workspaceId, JSON.stringify(pkg));
  const ticket = await prepare(old);
  const first = await client.command("plugin.draft.import", {
    workspaceId,
    sourceDigest: old.sourceDigest,
    handle: ticket.handle,
  });
  const draftId = first.result!.draftId!;
  const { hostId, dataEpoch } = await api.editingBase(workspaceId, draftId);
  const replace = { draftId, revision: 1, sourceDigest: old.sourceDigest, hostId, dataEpoch };
  const pending = await prepare(next);
  const params = { workspaceId, sourceDigest: next.sourceDigest, replace, handle: pending.handle };
  expect(
    (await client.command("plugin.draft.import", { ...params, replace: { ...replace, dataEpoch: "wrong" } })).status,
  ).toBe("rejected");
  expect(await api.editingBase(workspaceId, draftId)).toMatchObject({ revision: 1, sourceDigest: old.sourceDigest });
  const issued = await prepare(next);
  const retained = await prepare(next);
  const request = { ...params, handle: issued.handle };
  const result = await client.command("plugin.draft.import", request, "replace-directory-001");
  expect(result.result).toMatchObject({ draftId, revision: "2", sourceDigest: next.sourceDigest });
  expect(await client.command("plugin.draft.import", request, "replace-directory-001")).toEqual(result);
  expect((await client.command("plugin.draft.import", { ...params, handle: retained.handle })).status).toBe("rejected");
  expect(await api.exportSource(workspaceId, draftId, 2)).toEqual(next);
  expect(await api.exportSource(workspaceId, draftId, 1)).toEqual(old);
  expect((await api.drafts(workspaceId)).items).toHaveLength(1);
  expect((await api.list(workspaceId)).items.map((x) => x.installationId)).toEqual([builtinRankingId]);
}, 30000);

it("checks the entire revision before saving, including unchanged paths, replacements and shared blobs", async () => {
  const { api, client, workspaceId } = await fixture();
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Modules" })).result!.draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, "export const n = 1;");
  const save = (baseRevision: number, paths: string[], deletes: string[] = [], blob = blobId) =>
    client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision,
      files: paths.map((path) => ({ path, blobId: blob })),
      deletes,
    });
  const first = ["plugin.ts", ...Array.from({ length: 31 }, (_, i) => `src/m${i}.ts`)];
  expect((await save(0, first)).status).toBe("accepted");
  const before = await api.editingBase(workspaceId, draftId);
  expect((await save(1, ["extra.ts"])).error?.code).toBe("quota_exceeded");
  expect((await save(1, ["SRC/m1.ts"], ["src/m2.ts"])).status).toBe("rejected");
  expect(await api.editingBase(workspaceId, draftId)).toEqual(before);
  expect((await save(1, ["src/added.ts"], ["src/m1.ts"])).status).toBe("accepted");
  expect((await api.exportSource(workspaceId, draftId, 2)).files).toHaveLength(32);
  const next = ["plugin.tsx", ...Array.from({ length: 31 }, (_, i) => `next/n${i}.ts`)];
  expect(
    (
      await save(
        2,
        next,
        first.map((f) => (f === "src/m1.ts" ? "src/added.ts" : f)),
      )
    ).status,
  ).toBe("accepted");
  const after = await api.editingBase(workspaceId, draftId);
  expect(after.files.map((f) => f.path)).toEqual(next);
  const large = (await api.upload(workspaceId, draftId, "x".repeat(256 * 1024))).blobId;
  expect((await save(3, next.slice(0, 8), [], large)).error?.code).toBe("quota_exceeded");
  expect(await api.editingBase(workspaceId, draftId)).toEqual(after);
  expect((await api.exportSource(workspaceId, draftId, 3)).sourceDigest).toBe(after.sourceDigest);
}, 30000);

it.runIf(supportsDarwinRuntime())(
  "moves only verified source between Hosts and creates a new unapproved revision in one transaction",
  async () => {
    const first = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const second = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const actor = await first.agent("ask");
    const workspaceId = first.workspaceId;
    const { draftId } = (await actor.command("plugin.draft.create", { workspaceId, title: "Text sample" })).result!;
    const source = `import {defineAction,schema} from "ramulus";
export const meta={title:"Include tests",uses:[]};
export const echo=defineAction({id:"echo",uses:[],input:schema.string(),output:schema.string(),run(_ctx,text){return text}});`;
    const { blobId } = await actor.plugins!.upload(workspaceId, draftId!, source);
    const params = {
      workspaceId,
      draftId: draftId!,
      baseRevision: 0,
      files: [{ path: "plugin.ts", blobId }],
      deletes: [],
    };
    const checkpoint = await actor.command("plugin.draft.checkpoint", params);
    const bundle = await first.api.exportSource(workspaceId, draftId!, 1);
    const raw = JSON.stringify(bundle);
    expect(bundle.files).toEqual([{ path: "plugin.ts", blobId, source }]);
    expect(bundle.sourceDigest).toBe(checkpoint.result!.sourceDigest);
    for (const id of [draftId!, workspaceId, actor.agentId]) expect(raw).not.toContain(id);
    await expect(actor.plugins!.exportSource(workspaceId, draftId!, 1)).rejects.toBeTruthy();
    await expect(actor.plugins!.prepareSource(workspaceId, raw)).rejects.toBeTruthy();
    const target = second.workspaceId;
    const prepare = (text: string) => second.api.prepareSource(target, text);
    for (const bad of [
      raw.replace("Include tests", "changed"),
      raw.replace("plugin.ts", "../plugin.ts"),
      raw.replace("plugin.ts", "node_modules/plugin.ts"),
      raw.replace('"title":', '"title":"a","title":'),
      JSON.stringify({ ...bundle, authority: "operator" }),
      JSON.stringify({ ...bundle, files: [...bundle.files, ...bundle.files] }),
    ])
      await expect(prepare(bad)).rejects.toBeTruthy();
    const stale = await prepare(raw);
    const commit = (ticket: typeof stale, id?: string) =>
      second.client.command(
        "plugin.draft.import",
        { workspaceId: target, handle: ticket.handle, sourceDigest: ticket.sourceDigest },
        id,
      );
    await second.restart();
    expect((await commit(stale)).error?.code).toBe("consent_expired");
    expect((await second.api.drafts(target)).items).toHaveLength(0);
    const ticket = await prepare(raw);
    expect((await commit({ ...ticket, sourceDigest: "1".repeat(64) })).status).toBe("rejected");
    const accepted = await commit(ticket, "import-bundle-1");
    expect(accepted.status).toBe("accepted");
    expect(await commit(ticket, "import-bundle-1")).toEqual(accepted);
    expect((await commit(ticket)).status).toBe("rejected");
    const id = accepted.result!.draftId!;
    expect(id).not.toBe(draftId);
    await vi.waitFor(
      async () =>
        expect(await second.api.draft(target, id)).toMatchObject({
          status: "ready",
          revision: 1,
          sourceDigest: bundle.sourceDigest,
        }),
      { timeout: 10000 },
    );
    expect(await second.api.exportSource(target, id, 1)).toEqual(bundle);
    expect((await second.api.drafts(target)).items).toHaveLength(1);
    expect((await second.api.list(target)).items.map((i) => i.installationId)).toEqual([builtinRankingId]);
    const pending = await prepare(raw);
    for (const enabled of [true, false])
      expect(
        (
          await second.client.command("plugin.safeMode", {
            workspaceId: target,
            expectedRevision: enabled ? 0 : 1,
            enabled,
          })
        ).status,
      ).toBe("accepted");
    expect((await commit(pending)).status).toBe("rejected");
    expect((await second.api.drafts(target)).items).toHaveLength(1);
    const dangerous = await actor.plugins!.upload(workspaceId, draftId!, "password = forbidden-value");
    await actor.command("plugin.draft.checkpoint", {
      ...params,
      baseRevision: 1,
      files: [{ path: "plugin.ts", blobId: dangerous.blobId }],
    });
    await expect(first.api.exportSource(workspaceId, draftId!, 2)).rejects.toBeTruthy();
    expect(await first.api.exportSource(workspaceId, draftId!, 1)).toEqual(bundle);
  },
  30000,
);

it.runIf(supportsDarwinRuntime())(
  "rebuilds a transferred TypeScript package with its exact locked dependency and no grants",
  async () => {
    const a = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const b = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const { workspaceId, api, client } = a;
    const id = (await client.command("plugin.draft.create", { workspaceId, title: "Locked" })).result!.draftId!;
    const dependency = "export const number = 7;";
    const source = `import {number} from "@demo/example";
import {defineAction,schema} from "ramulus";
export const meta={title:"Locked",uses:[]};
export const example=defineAction({id:"example",uses:[],input:schema.object({}),output:schema.integer(),run(){return number}});`;
    const lock = {
      format: 1,
      sdkMajor: 1,
      compiler: "6.0.3",
      target: "ES2022",
      packages: [
        {
          name: "@demo/example",
          version: "1.0.0",
          license: "MIT",
          source: "bundle",
          entry: "index.ts",
          files: [{ path: "index.ts", sha256: digestOf(dependency) }],
        },
      ],
    };
    const files = [];
    for (const [path, text] of Object.entries({
      "plugin.ts": source,
      "plugin.lock.json": JSON.stringify(lock),
      "vendor/@demo/example/index.ts": dependency,
    }))
      files.push({ path, ...(await api.upload(workspaceId, id, text)) });
    await client.command("plugin.draft.checkpoint", { workspaceId, draftId: id, baseRevision: 0, files, deletes: [] });
    await vi.waitFor(async () => expect((await api.draft(workspaceId, id)).status).toBe("ready"), { timeout: 9000 });
    const draft = await api.draft(workspaceId, id);
    const bundle = await api.exportSource(workspaceId, id, 1);
    const tampered = bundle.files.map((file) => {
      if (file.path !== "vendor/@demo/example/index.ts") return file;
      const source = "export const number = 8;";
      return { ...file, source, blobId: digestOf(source) };
    });
    await expect(
      b.api.prepareSource(
        b.workspaceId,
        JSON.stringify({ ...bundle, sourceDigest: sourceDigest(tampered), files: tampered }),
      ),
    ).rejects.toBeTruthy();
    const ticket = await b.api.prepareSource(b.workspaceId, JSON.stringify(bundle));
    const imported = await b.client.command("plugin.draft.import", {
      workspaceId: b.workspaceId,
      handle: ticket.handle,
      sourceDigest: ticket.sourceDigest,
    });
    const copy = imported.result!.draftId!;
    await vi.waitFor(
      async () =>
        expect(await b.api.draft(b.workspaceId, copy)).toMatchObject({
          status: "ready",
          previewDigest: draft.previewDigest,
          lockDigest: draft.lockDigest,
        }),
      { timeout: 9000 },
    );
    const r = await b.api.draft(b.workspaceId, copy);
    expect(await b.api.run(b.workspaceId, r.runId!)).toMatchObject({ mode: "sample", result: 7 });
    expect((await b.api.list(b.workspaceId)).items).toHaveLength(1);
  },
  30000,
);

it("adapts an optional chart without losing events and blocks only the view needing a missing control", async () => {
  const { workspaceId, api, limited } = await fixture();
  const simple = limited(["panel", "text", "toggle"]);
  const smaller = limited(["panel", "text"]);
  const installationId = builtinRankingId;
  const identity = { workspaceId, installationId, generation: 1, input: {}, resourceRefs: [] };
  expect((await simple.plugins!.list(workspaceId)).items[0]?.unavailableActions).toBeUndefined();
  const first = (await smaller.plugins!.list(workspaceId)).items[0]!;
  expect(first.unavailableActions).toEqual(["open"]);
  expect(first.actions).toEqual(["open", "count"]);
  expect(first.changeSlots).toBeUndefined();
  const id = (await simple.command("plugin.invoke", { ...identity, actionId: "open" })).result!.runId!;
  const frame = async (revision: number) => {
    const read = () => simple.plugins!.run(workspaceId, id);
    await vi.waitFor(async () => expect((await read()).frame?.revision).toBe(revision), { timeout: 5000 });
    const panel = (await read()).frame!.root;
    if (panel.kind !== "panel") throw Error("missing_panel");
    expect(panel.children[1]).toMatchObject({ kind: "text", text: "work.ts [staged] · 2 / 2" });
    const toggle = panel.children[0];
    if (toggle?.kind !== "toggle") throw Error("missing_toggle");
    return toggle;
  };
  const toggle = await frame(1);
  const incompatible = await smaller.plugins!.run(workspaceId, id);
  expect(incompatible.diagnostic?.code).toBe("incompatible_contract");
  expect(incompatible.frame).toBeUndefined();
  expect(incompatible.result).toBeUndefined();
  expect((await api.run(workspaceId, id)).frame?.root).toMatchObject({
    children: [toggle, expect.objectContaining({ kind: "meter", value: 2 })],
  });
  expect(
    (
      await simple.command("plugin.input", {
        workspaceId,
        instance: id,
        revision: 1,
        generation: 1,
        event: toggle.event,
        value: true,
      })
    ).status,
  ).toBe("accepted");
  expect((await frame(2)).checked).toBe(true);
  const count = (await smaller.command("plugin.invoke", { ...identity, actionId: "count", input: { staged: true } }))
    .result!.runId!;
  await vi.waitFor(async () => expect((await smaller.plugins!.run(workspaceId, count)).result).toEqual({ total: 1 }), {
    timeout: 5000,
  });
});

it("pins an approved revision, rejects stale changes, revokes Agent access and restores only the allowed data scope", async () => {
  const { workspaceId, api, client, agent } = await fixture({ pluginScripts: reviewRuntime() });
  const owner = await agent("ask");
  const { result } = await owner.command("plugin.draft.create", { workspaceId, title: "Personal list" });
  const draftId = result!.draftId!;
  const identity = { workspaceId, installationId: draftId };
  const scope = { workspaceId, draftId };
  async function change(baseRevision: number) {
    const source = reviewSource("Tests", baseRevision + 1);
    const { blobId } = await owner.plugins!.upload(workspaceId, draftId, source);
    const receipt = await owner.command("plugin.draft.checkpoint", {
      ...scope,
      baseRevision,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    expect(receipt.status).toBe("accepted");
    await vi.waitFor(
      async () => expect((await api.draft(workspaceId, draftId)).previewRevision).toBe(baseRevision + 1),
      { timeout: 5000 },
    );
    return (await api.draft(workspaceId, draftId)).previewDigest!;
  }
  async function install(digest: string, revision: number, expectedGeneration: number) {
    const proposal = await owner.command("plugin.propose", { ...scope, digest, revision, requestedActions: ["open"] });
    if (proposal.status === "rejected") return proposal;
    const approval = { workspaceId, digest, expectedGeneration };
    const op = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
    return client.command("plugin.activate", { ...approval, operationId: op.result!.operationId! });
  }
  const first = await change(0);
  expect((await install(first, 1, 0)).status).toBe("accepted");
  expect((await client.command("plugin.pin", { ...identity, expectedGeneration: 1, pinned: true })).status).toBe(
    "accepted",
  );
  const second = await change(1);
  expect((await install(second, 2, 2)).error?.code).toBe("generation_conflict");
  await client.command("plugin.pin", { ...identity, expectedGeneration: 2, pinned: false });
  expect((await install(second, 2, 3)).status).toBe("accepted");
  const details = await api.details(workspaceId, draftId);
  expect(details.agents[0]?.id).toBe(owner.agentId);
  expect(details.history).toMatchObject([{ generation: 3, digest: first }]);
  expect(details.authoring).toEqual({ draftId, agentId: owner.agentId });
  await expect(owner.plugins!.details(workspaceId, draftId)).rejects.toThrow();
  const undo = { ...identity, expectedGeneration: 4, generation: 3, digest: first };
  expect((await client.command("plugin.rollback", { ...undo, digest: second })).status).toBe("rejected");
  expect((await client.command("plugin.rollback", undo)).status).toBe("accepted");
  expect((await client.command("plugin.rollback", undo)).status).toBe("rejected");
  expect((await api.details(workspaceId, draftId)).installation.digest).toBe(first);
  await client.command("plugin.permission.revoke", { ...identity, expectedGeneration: 5, agentId: owner.agentId });
  expect((await owner.plugins!.list(workspaceId)).items.map((i) => i.installationId)).not.toContain(draftId);
  await expect(owner.plugins!.describe(workspaceId, draftId, "open")).rejects.toThrow();
  expect((await api.details(workspaceId, draftId)).agents).toEqual([]);
  expect(
    (await client.command("plugin.uninstall", { ...identity, expectedGeneration: 6, deleteData: true })).status,
  ).toBe("accepted");
  expect((await api.list(workspaceId)).items.map((i) => i.installationId)).toEqual([builtinRankingId]);
  await expect(api.details(workspaceId, draftId)).rejects.toThrow();
}, 30000);

it.each(["prepared", "active"] as const)(
  "rejects old private approvals and grants after uninstall and restore of the %s backup",
  async (stage) => {
    const f = await fixture({ pluginScripts: reviewRuntime() });
    const { workspaceId, api, client, git, restart } = f;
    const author = await f.agent("ask");
    const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Restored review" })).result!
      .draftId!;
    const { blobId } = await author.plugins!.upload(workspaceId, draftId, reviewSource("Tests"));
    const draft = { workspaceId, draftId };
    await author.command("plugin.draft.checkpoint", {
      ...draft,
      baseRevision: 0,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    const activity = () => api.activity(workspaceId, author.agentId);
    await vi.waitFor(async () => expect((await activity()).draft?.status).toBe("ready"), { timeout: 5000 });
    const digest = (await activity()).draft!.previewDigest!;
    const scope = { workspaceId, installationId: draftId };
    async function prepare(expectedGeneration: number) {
      const proposed = await client.command("plugin.propose", {
        ...draft,
        revision: 1,
        digest,
        requestedActions: ["open"],
      });
      const proposalId = proposed.result!.proposalId!;
      expect((await activity()).proposal).toMatchObject({ proposalId, expectedGeneration });
      const review = { workspaceId, digest, expectedGeneration };
      const op = await client.command("plugin.prepare", { ...review, proposalId });
      expect(op.status).toBe("accepted");
      return { ...review, operationId: op.result!.operationId! };
    }
    const stale = await prepare(0);
    const original = f.host.repo.db.name;
    const backup = join(git, "private.db");
    if (stage === "prepared") await f.host.repo.db.backup(backup);
    expect((await client.command("plugin.activate", stale)).status).toBe("accepted");
    const view = () => api.details(workspaceId, draftId);
    expect((await view()).agents).toMatchObject([{ id: author.agentId }]);
    const invoke = { ...scope, generation: 1, actionId: "open", input: {}, resourceRefs: [] };
    const receipt = await client.command("plugin.invoke", invoke);
    await vi.waitFor(
      async () => expect((await api.run(workspaceId, receipt.result!.runId!)).status).toBe("succeeded"),
      { timeout: 5000 },
    );
    expect((await view()).recent).toHaveLength(1);
    expect((await client.command("plugin.pin", { ...scope, expectedGeneration: 1, pinned: true })).status).toBe(
      "accepted",
    );
    if (stage === "active") await f.host.repo.db.backup(backup);
    expect(
      (await client.command("plugin.uninstall", { ...scope, expectedGeneration: 2, deleteData: false })).status,
    ).toBe("accepted");
    await restart(() => copyFileSync(backup, original));
    expect((await client.command("plugin.activate", stale)).status).toBe("rejected");
    expect(await activity()).toMatchObject({ installation: null, proposal: null });
    expect((await client.command("plugin.invoke", { ...invoke, generation: 2 })).status).toBe("rejected");
    const fresh = await prepare(3);
    expect((await client.command("plugin.activate", fresh)).result?.generation).toBe("4");
    await restart();
    expect(await view()).toMatchObject({
      installation: { generation: 4, status: "active" },
      agents: [],
      history: [],
      recent: [],
    });
    expect((await view()).installation.pinned).toBeFalsy();
    expect(
      (await client.command("plugin.uninstall", { ...scope, expectedGeneration: 4, deleteData: true })).status,
    ).toBe("accepted");
    await restart(() => copyFileSync(backup, original));
    expect((await client.command("plugin.activate", await prepare(5))).result?.generation).toBe("6");
    expect((await view()).agents).toEqual([]);
  },
  30000,
);

it("keeps private drafts discoverable, reads exact revisions and preserves competing edits as separate copies", async () => {
  const { api, client, workspaceId, agent, restart } = await fixture({ pluginScripts: reviewRuntime() });
  const { draftId } = (await client.command("plugin.draft.create", { workspaceId, title: "Private list" })).result!;
  const id = draftId!;
  const other = await agent("ask");
  const save = async (baseRevision: number, text: string) => {
    const { blobId } = await api.upload(workspaceId, id, text);
    return client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId: id,
      baseRevision,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
  };
  const initial = reviewSource("Tests");
  expect((await save(0, initial)).status).toBe("accepted");
  await waitForBuild(async () =>
    expect((await api.draftActivity(workspaceId, id)).draft).toMatchObject({
      previewRevision: 1,
      previewAction: "open",
    }),
  );
  expect((await api.drafts(workspaceId)).items).toMatchObject([{ draftId: id, revision: 1 }]);
  expect((await other.plugins!.drafts(workspaceId)).items).toHaveLength(0);
  await expect(other.plugins!.revision(workspaceId, id, 1, "plugin.tsx")).rejects.toThrow();
  await expect(other.plugins!.draftActivity(workspaceId, id)).rejects.toThrow();
  expect((await save(1, "{")).status).toBe("accepted");
  expect((await save(1, "{}")).error?.code).toBe("draft_conflict");
  await waitForBuild(async () =>
    expect((await api.draftActivity(workspaceId, id)).draft).toMatchObject({
      revision: 2,
      previewRevision: 1,
      status: "failed",
    }),
  );
  expect((await api.revision(workspaceId, id, 1)).source).toBeUndefined();
  expect((await api.revision(workspaceId, id, 1, "plugin.tsx")).source).toBe(initial);
  await expect(api.revision(workspaceId, id, 1, "../plugin.tsx")).rejects.toThrow();
  const fork = await client.command("plugin.draft.fork", { workspaceId, draftId: id, revision: 1, title: "Second" });
  const copy = fork.result!.draftId!;
  await restart();
  expect((await api.drafts(workspaceId)).items).toHaveLength(2);
  expect((await api.revision(workspaceId, id, 2, "plugin.tsx")).source).toBe("{");
  expect((await api.revision(workspaceId, copy, 1, "plugin.tsx")).source).toBe(initial);
  const remove = { workspaceId, draftId: id, revision: 2 };
  expect((await client.command("plugin.draft.delete", { ...remove, revision: 1 })).error?.code).toBe("draft_conflict");
  expect((await client.command("plugin.draft.delete", remove)).status).toBe("accepted");
  await expect(api.revision(workspaceId, id, 1, "plugin.tsx")).rejects.toThrow();
  await restart();
  expect((await api.drafts(workspaceId)).items.map((d) => d.draftId)).toEqual([copy]);
  await expect(api.draft(workspaceId, id)).rejects.toThrow();
  expect((await api.revision(workspaceId, copy, 1, "plugin.tsx")).source).toBe(initial);
}, 30000);

it("isolates browser event audiences and only mirrors Agent activity to operators", async () => {
  const { host, workspaceId } = await fixture();
  const ctx = new PluginContext({
    repo: host.repo,
    hostId: "h",
    dataEpoch: "e",
    readChanges: async () => [],
    watchAgent: (id, check) => host.agentAccess.watchSession(id, check),
    resolve: (id) => ({ id, kind: id.startsWith("browser:") ? "operator" : "agent", session: id, readOnly: false }),
    build: async () => ({ ok: false, diagnostic: { code: "interrupted", retry: "edit" } }),
  });
  const a = "browser:a",
    b = "browser:b",
    agent = "agent:test";
  const before = ctx.changes(a, workspaceId, -1).seq;
  host.repo.write(() => {
    for (const [owner, resourceId] of [
      [a, "a"],
      [b, "b"],
      [agent, "test"],
    ] as const)
      ctx.notify(owner, { type: "plugin.draft.changed", workspaceId, resourceId, revision: 1, status: "ready" });
  });
  const visible = (id: string) => ctx.changes(id, workspaceId, before).events.map((e) => e.resourceId);
  expect(visible(a)).toEqual(["a", "test"]);
  expect(visible(b)).toEqual(["b", "test"]);
  expect(visible(agent)).toEqual(["test"]);
}, 30000);

it("preserves view preferences across restart and enforces a persistent workspace safe mode without disabling core", async () => {
  const { workspaceId, client, api, agent, restart } = await fixture({ pluginScripts: reviewRuntime() });
  const author = await agent("ask");
  const safety = { workspaceId, enabled: true, expectedRevision: 0 };
  await expect(author.command("plugin.safeMode", safety)).rejects.toMatchObject({ status: 403, code: "human_only" });
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Review" })).result!.draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, reviewSource("Tests"));
  const save = { workspaceId, draftId, baseRevision: 0, files: [{ path: "plugin.tsx", blobId }], deletes: [] };
  await client.command("plugin.draft.checkpoint", save);
  const get = () => api.draft(workspaceId, draftId);
  await vi.waitFor(async () => expect((await get()).status).toBe("ready"), { timeout: 5000 });
  const digest = (await get()).previewDigest!;
  const q = await client.command("plugin.propose", {
    workspaceId,
    draftId,
    revision: 1,
    digest,
    requestedActions: ["open"],
  });
  const approval = { workspaceId, digest, expectedGeneration: 0 };
  const op = await client.command("plugin.prepare", { ...approval, proposalId: q.result!.proposalId! });
  await client.command("plugin.activate", { ...approval, operationId: op.result!.operationId! });
  const invoke = (installationId = draftId, generation = 1) =>
    client.command("plugin.invoke", {
      workspaceId,
      installationId,
      generation,
      actionId: "open",
      input: {},
      resourceRefs: [],
    });
  const view = async (generation = 1) => {
    const id = (await invoke(draftId, generation)).result!.runId!;
    await vi.waitFor(async () => expect((await api.run(workspaceId, id)).frame).toBeDefined(), { timeout: 10000 });
    const frame = (await api.run(workspaceId, id)).frame!;
    const control = frame.root.kind === "panel" && frame.root.children[0];
    if (!control || control.kind !== "toggle") throw Error();
    return {
      checked: control.checked,
      input: { workspaceId, instance: id, generation, revision: frame.revision, event: control.event, value: true },
    };
  };
  const first = await view(),
    second = await view();
  expect(first.checked).toBe(false);
  expect((await client.command("plugin.input", first.input)).status).toBe("accepted");
  await vi.waitFor(async () => expect((await api.run(workspaceId, first.input.instance)).frame?.revision).toBe(2), {
    timeout: 5000,
  });
  expect((await client.command("plugin.input", second.input)).status).toBe("accepted");
  await vi.waitFor(
    async () => expect((await api.run(workspaceId, second.input.instance)).diagnostic?.code).toBe("state_conflict"),
    { timeout: 5000 },
  );
  expect((await api.details(workspaceId, draftId)).preferences).toEqual({ includeTests: true });
  expect((await client.command("plugin.safeMode", safety)).status).toBe("accepted");
  expect((await client.command("plugin.safeMode", safety)).error?.code).toBe("generation_conflict");
  expect((await invoke()).status).toBe("rejected");
  expect((await client.command("plugin.draft.checkpoint", { ...save, baseRevision: 1 })).status).toBe("rejected");
  expect((await invoke(builtinRankingId)).status).toBe("accepted");
  await restart();
  expect((await api.list(workspaceId)).safeMode).toEqual({ enabled: true, revision: 1 });
  expect((await invoke()).status).toBe("rejected");
  expect((await client.command("plugin.safeMode", { workspaceId, enabled: false, expectedRevision: 1 })).status).toBe(
    "accepted",
  );
  expect((await view()).checked).toBe(true);
  expect(
    (await client.command("plugin.data.delete", { workspaceId, installationId: draftId, expectedGeneration: 1 }))
      .status,
  ).toBe("accepted");
  expect((await view(2)).checked).toBe(false);
  expect((await api.details(workspaceId, draftId)).storedBytes).toBe(0);
}, 60000);

it("keeps the last successful sample, its toggle and selected digest across a failed build and repair", async () => {
  const { workspaceId, client, api } = await fixture({ pluginScripts: reviewRuntime() });
  const { result } = await client.command("plugin.draft.create", { workspaceId, title: "My ranking" });
  const draftId = result!.draftId!;
  const file = "plugin.tsx";
  const source = reviewSource("Include tests");
  const checkpoint = async (baseRevision: number, source: string) => {
    const { blobId } = await api.upload(workspaceId, draftId, source);
    return client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision,
      files: [{ path: file, blobId }],
      deletes: [],
    });
  };
  const draft = () => api.draft(workspaceId, draftId);
  const rows = (run: PluginRun) =>
    run.frame?.root.kind === "panel"
      ? run.frame.root.children.flatMap((n) => (n.kind === "meter" ? [n.value] : []))
      : [];
  const load = (data: PluginDraft) => api.run(workspaceId, data.runId!);
  expect((await checkpoint(0, source)).status).toBe("accepted");
  await waitForBuild(async () => expect((await draft()).status).toBe("ready"));
  const first = await draft();
  const preview = await load(first);
  expect(rows(preview)).toEqual([29, 14]);
  const frame = preview.frame!;
  const control = frame.root.kind === "panel" && frame.root.children[0];
  if (!control || control.kind !== "toggle") throw new Error("Expected a toggle");
  await client.command("plugin.input", {
    workspaceId,
    instance: frame.instance,
    generation: frame.generation,
    revision: 1,
    event: control.event,
    value: true,
  });
  await vi.waitFor(async () => expect(rows(await load(first))).toEqual([36, 29, 14, 7]), { timeout: 5000 });
  expect((await checkpoint(0, "{}")).error?.code).toBe("draft_conflict");
  await checkpoint(1, "{");
  await waitForBuild(async () => expect((await draft()).status).toBe("failed"));
  expect((await draft()).previewRevision).toBe(1);
  expect(rows(await load(first))).toEqual([36, 29, 14, 7]);
  const limited = reviewSource("Include tests", 2);
  await checkpoint(2, limited);
  await waitForBuild(async () => expect((await draft()).previewRevision).toBe(3));
  expect(rows(await load(await draft()))).toEqual([36, 29]);
  const digest = first.previewDigest!;
  const proposal = await client.command("plugin.propose", {
    workspaceId,
    draftId,
    digest,
    revision: 1,
    requestedActions: ["open"],
  });
  const proposalId = proposal.result!.proposalId!;
  const approval = { workspaceId, digest, expectedGeneration: 0 };
  expect(
    (await client.command("plugin.prepare", { ...approval, proposalId, digest: "a".repeat(64) })).error?.code,
  ).toBe("digest_mismatch");
  const prepare = await client.command("plugin.prepare", { ...approval, proposalId });
  const operationId = prepare.result!.operationId!;
  const active = await client.command("plugin.activate", { ...approval, operationId });
  expect(active.result).toEqual({ installationId: draftId, generation: "1" });
  expect((await api.describe(workspaceId, draftId, "open")).installation.digest).toBe(digest);
  expect((await client.command("plugin.activate", { ...approval, operationId })).status).toBe("rejected");
  const events = (await api.changes(workspaceId, 0)).events;
  expect(events.filter((e) => e.type === "plugin.preview.ready").map((e) => e.revision)).toEqual([1, 3]);
  expect(JSON.stringify(events)).not.toContain("work.ts");
}, 20000);

it("keeps Agent drafts private from other Agents and reserves activation for humans", async () => {
  const { workspaceId, agent, api } = await fixture();
  const creator = await agent("ask");
  const viewer = await agent("read-only");
  const params = { workspaceId, title: "Proposal" };
  const created = await creator.command("plugin.draft.create", params);
  const draftId = created.result!.draftId!;
  expect((await api.draft(workspaceId, draftId)).title).toBe(params.title);
  await expect(viewer.plugins!.draft(workspaceId, draftId)).rejects.toThrow();
  expect((await viewer.plugins!.changes(workspaceId, 0)).events).toEqual([]);
  await expect(viewer.command("plugin.draft.create", params)).rejects.toThrow();
  await expect(
    creator.command("plugin.disable", { workspaceId, installationId: builtinRankingId, expectedGeneration: 1 }),
  ).rejects.toThrow();
}, 20000);

it("returns the current contract and complete built-in details without prototype query flags", async () => {
  const { workspaceId, rawPluginRead: rawRead } = await fixture();
  const support = await rawRead(Routes.pluginCapabilities);
  expect(await support.json()).toMatchObject({ sdkMajor: 1, sdkMinor: 2, entries: ["builtin"] });
  const list = await rawRead(`${Routes.pluginInstallations}?workspaceId=${workspaceId}`);
  const catalog = (await list.json()) as {
    items: Array<{ installationId: string; generation: number; digest: string }>;
  };
  expect(catalog.items[0]).toMatchObject({
    installationId: builtinRankingId,
    changeSlots: expect.any(Array),
  });
  const tools = await rawRead(`${Routes.pluginTools}?workspaceId=${workspaceId}`);
  const agentTools = (await tools.json()) as Array<{
    id: string;
    installationId: string;
    actionId: string;
    generation: number;
    digest: string;
  }>;
  const openTool = agentTools.find((tool) => tool.installationId === builtinRankingId && tool.actionId === "open");
  expect(agentTools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: pluginAgentToolId(builtinRankingId, "open", openTool?.generation, openTool?.digest),
        installationId: builtinRankingId,
        actionId: "open",
        command: { type: "plugin.invoke", installationId: builtinRankingId, actionId: "open", generation: 1 },
      }),
    ]),
  );
  const detail = await rawRead(`${Routes.pluginDetails(builtinRankingId)}?workspaceId=${workspaceId}`);
  expect((await detail.json()).recent).toEqual([]);
});

it("keeps Agent tool IDs distinct when installation and action IDs contain separators", () => {
  expect(pluginAgentToolId("a-b", "c")).not.toBe(pluginAgentToolId("a", "b-c"));
  expect(pluginAgentToolId("a-b", "c")).toMatch(/^plugin-[0-9a-f]{24}$/);
});

it("keeps change views distinct by installation and projects the available slots", async () => {
  const { workspaceId, client, api, git, agent } = await fixture({ pluginScripts: reviewRuntime() });
  const acting = await agent("ask");
  const install = async () => {
    const draftId = (await acting.command("plugin.draft.create", { workspaceId, title: "Changes by line count" }))
      .result!.draftId!;
    const uploaded = await acting.plugins!.upload(workspaceId, draftId, reviewSource("Tests"));
    await acting.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.tsx", blobId: uploaded.blobId }],
      deletes: [],
    });
    await vi.waitFor(
      async () => {
        const state = await api.draft(workspaceId, draftId);
        if (state.status === "failed") throw Error(JSON.stringify(state));
        expect(state.status).toBe("ready");
      },
      {
        timeout: 8000,
      },
    );
    const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
    const request = await acting.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      revision: 1,
      requestedActions: ["open"],
    });
    const approval = { workspaceId, digest, expectedGeneration: 0 };
    const op = await client.command("plugin.prepare", { ...approval, proposalId: request.result!.proposalId! });
    expect(
      (await client.command("plugin.activate", { ...approval, operationId: op.result!.operationId! })).status,
    ).toBe("accepted");
    return draftId;
  };
  const a = await install(),
    b = await install();
  const identifiers = [builtinRankingId, a, b];
  const catalog = await api.list(workspaceId);
  expect(catalog.items.map((i) => i.installationId).sort()).toEqual([...identifiers].sort());
  const slots = ["workspace.panel", "conversation.result", "selection"];
  for (const item of catalog.items) {
    expect(item.changeSlots).toEqual(slots);
    expect((await api.describe(workspaceId, item.installationId, "open")).action.slots).toEqual(
      expect.arrayContaining([...slots, "agent.action", "cli", "palette"]),
    );
  }
  writeFileSync(join(git, "other.ts"), "excluded\n");
  execFileSync("git", ["add", "other.ts"], { cwd: git });
  writeFileSync(join(git, "work.ts"), "one\ntwo\nthree\n");
  const invoke = async (installationId: string, caller = client) => {
    const scope = { workspaceId, installationId, generation: 1, actionId: "open" };
    const handle = (await caller.command("plugin.selection", { ...scope, paths: ["work.ts"] })).result!.handle!;
    const runId = (await caller.command("plugin.invoke", { ...scope, resourceRefs: [handle], input: {} })).result!
      .runId!;
    await vi.waitFor(async () => expect((await caller.plugins!.run(workspaceId, runId)).status).toBe("succeeded"), {
      timeout: 6000,
    });
    const run = await caller.plugins!.run(workspaceId, runId);
    return run.frame?.root.kind === "panel"
      ? run.frame.root.children.flatMap((n) => (n.kind === "meter" ? [{ path: n.label, lines: n.value }] : []))
      : [];
  };
  const reference = await invoke(builtinRankingId);
  expect(reference).toEqual([
    { path: "work.ts", lines: 2 },
    { path: "work.ts", lines: 1 },
  ]);
  expect(await invoke(a)).toEqual(reference);
  expect(await invoke(b, acting)).toEqual(reference);
  expect((await api.details(workspaceId, b)).recent).toEqual([]);
  expect((await api.details(workspaceId, a)).recent).toMatchObject([{ actionId: "open", status: "succeeded" }]);
  const linked = (await api.details(workspaceId, a)).recent![0]!.trace!;
  expect(linked.sourceRevision).toBe(1);
  for (const ref of [linked.invocation, linked.activation, linked.approval, linked.build])
    expect(ref).toMatch(/^[a-f0-9]{24}$/);
  expect(new Set([linked.invocation, linked.activation, linked.approval, linked.build]).size).toBe(4);
  const old = { workspaceId, installationId: a, actionId: "open", generation: 1 };
  const handle = (await client.command("plugin.selection", { ...old, paths: ["work.ts"] })).result!.handle!;
  expect(
    (
      await client.command("plugin.uninstall", {
        workspaceId,
        installationId: a,
        expectedGeneration: 1,
        deleteData: true,
      })
    ).status,
  ).toBe("accepted");
  expect((await client.command("plugin.invoke", { ...old, input: {}, resourceRefs: [handle] })).status).toBe(
    "rejected",
  );
  expect(
    (await client.command("plugin.invoke", { ...old, installationId: b, input: {}, resourceRefs: [handle] })).status,
  ).toBe("rejected");
  expect((await api.list(workspaceId)).items.map((i) => i.installationId).sort()).toEqual([builtinRankingId, b].sort());
  expect(await invoke(b)).toEqual(reference);
}, 35000);

it("bounds local diagnostics to ten installed runs without disclosing content or duplicating receipts", async () => {
  const { workspaceId, api, client, restart } = await fixture();
  const ids: string[] = [];
  for (let n = 0; n < 12; n++) {
    const input = {
      workspaceId,
      installationId: builtinRankingId,
      generation: 1,
      actionId: "open",
      input: {},
      resourceRefs: [],
    };
    const receipt = await client.command("plugin.invoke", input);
    ids.unshift(receipt.result!.runId!);
    expect(await client.command("plugin.invoke", input, receipt.commandId)).toEqual(receipt);
  }
  await vi.waitFor(
    async () =>
      expect((await api.details(workspaceId, builtinRankingId)).recent!.every((r) => r.status === "succeeded")).toBe(
        true,
      ),
    { timeout: 8500 },
  );
  await restart();
  const rows = (await api.details(workspaceId, builtinRankingId)).recent!;
  expect(rows.map((r) => r.runId)).toEqual(ids.slice(0, 10));
  expect(JSON.stringify(rows)).not.toMatch(/work\.ts|result|frame|workspaceId|handle/);
}, 25000);

it("constrains a one-use selection to its action and initiating session, including replay", async () => {
  const { workspaceId, client, api, agent } = await fixture();
  const identity = { workspaceId, installationId: builtinRankingId, generation: 1, actionId: "open" };
  const choice = await client.command("plugin.selection", { ...identity, paths: ["other.ts"] });
  const input = { ...identity, input: {}, resourceRefs: [choice.result!.handle!] };
  const other = await agent("ask");
  expect((await other.command("plugin.invoke", input)).error?.code).toBe("scope_changed");
  expect(
    (await client.command("plugin.invoke", { ...input, actionId: "count", input: { staged: false } })).error?.code,
  ).toBe("scope_changed");
  const receipt = await client.command("plugin.invoke", input);
  expect(receipt.status).toBe("accepted");
  expect(await client.command("plugin.invoke", input, receipt.commandId)).toEqual(receipt);
  expect((await client.command("plugin.invoke", input)).error?.code).toBe("scope_changed");
  await vi.waitFor(
    async () => expect((await api.run(workspaceId, receipt.result!.runId!)).result).toMatchObject({ rows: [] }),
    { timeout: 6000 },
  );
}, 20000);

it("keeps watch checkpoints bound to the observed Host, epoch and full manifest through commit", async () => {
  const { workspaceId, client, api } = await fixture();
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Watched" })).result!.draftId!;
  const { hostId, dataEpoch } = await api.editingBase(workspaceId, draftId);
  const body = "\ufeff// test\r\n";
  const { blobId } = await api.upload(workspaceId, draftId, body);
  expect(blobId).toBe(digestOf(body));
  const files = [{ path: "plugin.ts", blobId }];
  const expected = { hostId, dataEpoch, sourceDigest: sourceDigest([]) };
  const args = { workspaceId, draftId, files, deletes: [], baseRevision: 0 };
  for (const change of [{ hostId: "wrong" }, { dataEpoch: "previous" }, { sourceDigest: sourceDigest(files) }]) {
    const refused = await client.command("plugin.draft.checkpoint", {
      ...args,
      editingBase: { ...expected, ...change },
    });
    expect(refused.error?.code).toBe("draft_conflict");
  }
  expect(await api.editingBase(workspaceId, draftId)).toMatchObject({ revision: 0, files: [] });
  const accepted = await client.command("plugin.draft.checkpoint", { ...args, editingBase: expected });
  expect(accepted.result).toMatchObject({ revision: "1", sourceDigest: sourceDigest(files) });
  expect((await api.revision(workspaceId, draftId, 1, "plugin.ts")).source).toBe(body);
  expect(
    (await client.command("plugin.draft.checkpoint", { ...args, baseRevision: 1, editingBase: expected })).error?.code,
  ).toBe("draft_conflict");
}, 15000);

it("forks an Agent checkpoint to the operator’s private editor without inheriting a proposal, source changes or access", async () => {
  const { workspaceId, client, api, agent } = await fixture({ pluginScripts: reviewRuntime() });
  const author = await agent("ask");
  const peer = await agent("ask");
  const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Agent review" })).result!
    .draftId!;
  const scope = { workspaceId, draftId };
  const save = async (baseRevision: number, text: string) => {
    const { blobId } = await author.plugins!.upload(workspaceId, draftId, text);
    expect(
      (
        await author.command("plugin.draft.checkpoint", {
          ...scope,
          baseRevision,
          files: [{ path: "plugin.tsx", blobId }],
          deletes: [],
        })
      ).status,
    ).toBe("accepted");
    await vi.waitFor(
      async () => expect((await api.draft(workspaceId, draftId)).previewRevision).toBe(baseRevision + 1),
      { timeout: 5000 },
    );
  };
  expect(await author.plugins!.editingBase(workspaceId, draftId)).toMatchObject({ ...scope, revision: 0, files: [] });
  await expect(peer.plugins!.editingBase(workspaceId, draftId)).rejects.toThrow();
  await expect(api.editingBase(workspaceId, draftId)).rejects.toThrow();
  const first = reviewSource("Earlier");
  await save(0, first);
  await save(1, reviewSource("Latest"));
  const draft = await api.draft(workspaceId, draftId);
  expect(
    (
      await author.command("plugin.propose", {
        ...scope,
        revision: 2,
        digest: draft.previewDigest!,
        requestedActions: ["open"],
      })
    ).status,
  ).toBe("accepted");
  const fork = { ...scope, revision: 1, title: "Earlier" };
  expect((await peer.command("plugin.draft.fork", fork)).error?.code).toBe("not_found");
  const created = await client.command("plugin.draft.fork", fork);
  expect(created.status).toBe("accepted");
  expect(await client.command("plugin.draft.fork", fork, created.commandId)).toEqual(created);
  const copy = created.result!.draftId!;
  expect(copy).not.toBe(draftId);
  expect((await api.revision(workspaceId, copy, 1, "plugin.tsx")).source).toBe(first);
  expect((await api.activity(workspaceId, author.agentId)).draft?.draftId).toBe(draftId);
  expect((await api.activity(workspaceId, author.agentId)).proposal?.revision).toBe(2);
  expect(await api.draftActivity(workspaceId, copy)).toMatchObject({ proposal: null, installation: null });
  await expect(author.plugins!.draft(workspaceId, copy)).rejects.toThrow();
  expect((await api.drafts(workspaceId)).items.map((x) => x.draftId)).toEqual([copy]);
  expect((await api.list(workspaceId)).items.map((x) => x.installationId)).toEqual([builtinRankingId]);
}, 20000);

it("lists conversation drafts only for an operator and checks the agent and revision on deletion", async () => {
  const { host, client, api, agent, workspaceId, restart } = await fixture({
    pluginScripts: reviewRuntime(),
  });
  const author = await agent("ask"),
    peer = await agent("ask");
  const { agentId } = author;
  const create = async (title: string) =>
    (await author.command("plugin.draft.create", { workspaceId, title })).result!.draftId!;
  const first = await create("First"),
    second = await create("Second"),
    third = await create("Third");
  const list = async () => (await api.conversationDrafts(workspaceId, agentId)).items;
  expect((await list()).map((d) => d.draftId)).toEqual([third, second, first]);
  expect((await api.drafts(workspaceId)).items).toEqual([]);
  expect((await api.activity(workspaceId, agentId)).conversationDraftCount).toBe(3);
  expect((await author.plugins!.activity(workspaceId, agentId)).conversationDraftCount).toBeUndefined();
  await expect(author.plugins!.conversationDrafts(workspaceId, agentId)).rejects.toThrow();
  await expect(peer.plugins!.conversationDrafts(workspaceId, agentId)).rejects.toThrow();
  expect((await api.conversationDrafts(workspaceId, peer.agentId)).items).toEqual([]);
  await expect(api.draftActivity(workspaceId, first)).rejects.toThrow();
  await expect(api.draftActivity(workspaceId, first, undefined, peer.agentId)).rejects.toThrow();
  expect((await api.draftActivity(workspaceId, first, undefined, agentId)).draft?.title).toEqual("First");
  const request = { workspaceId, draftId: first, revision: 0 };
  expect((await client.command("plugin.draft.delete", request)).error?.code).toBe("permission_denied");
  expect((await client.command("plugin.draft.delete", { ...request, agentId: peer.agentId })).error?.code).toBe(
    "permission_denied",
  );
  await expect(author.command("plugin.draft.delete", { ...request, agentId })).rejects.toMatchObject({
    status: 403,
    code: "human_only",
  });
  const { blobId } = await author.plugins!.upload(workspaceId, first, reviewSource("First"));
  await author.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId: first,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  await vi.waitFor(async () => expect((await api.activity(workspaceId, agentId)).draft?.status).toBe("ready"), {
    timeout: 5000,
  });
  expect((await list()).map((d) => d.draftId)).toEqual([first, third, second]);
  expect((await client.command("plugin.draft.delete", { ...request, agentId })).error?.code).toBe("draft_conflict");
  const remove = { ...request, agentId, revision: 1 };
  const deleted = await client.command("plugin.draft.delete", remove);
  expect(deleted.status).toBe("accepted");
  expect(await client.command("plugin.draft.delete", remove, deleted.commandId)).toEqual(deleted);
  await expect(api.draftActivity(workspaceId, first, undefined, agentId)).rejects.toThrow();
  expect((await api.activity(workspaceId, agentId)).draft?.draftId).toBe(third);
  // Upgrade a single-pointer record from a Host without the recent list.
  host.repo.write(() =>
    host.repo.plugins.saveRecord({
      kind: "activity",
      workspace: workspaceId,
      owner: `agent:${agentId}`,
      id: agentId,
      data: { id: third },
    }),
  );
  await restart();
  expect((await list()).map((d) => d.draftId)).toEqual([third, second]);
  expect((await client.command("plugin.draft.delete", { ...request, agentId, draftId: third })).status).toBe(
    "accepted",
  );
  expect((await api.activity(workspaceId, agentId)).draft?.draftId).toBe(second);
  expect((await client.command("plugin.draft.delete", { ...request, agentId, draftId: second })).status).toBe(
    "accepted",
  );
  expect(await list()).toEqual([]);
  expect((await api.activity(workspaceId, agentId)).draft).toBeNull();
}, 30000);

it("lets the operator propose an agent's successful sample after its turn without sharing authority with peers", async () => {
  const { client, agent, api, workspaceId, host } = await fixture({ pluginScripts: reviewRuntime() });
  const owner = await agent("ask"),
    peer = await agent("ask");
  const created = await owner.command("plugin.draft.create", { workspaceId, title: "Review changes" });
  const draftId = created.result!.draftId!;
  const { blobId } = await owner.plugins!.upload(workspaceId, draftId, reviewSource("Test"));
  await owner.command("plugin.draft.checkpoint", {
    draftId,
    workspaceId,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  const load = () => api.activity(workspaceId, owner.agentId);
  await waitForBuild(async () =>
    expect(await load()).toMatchObject({ draft: { draftId, status: "ready" }, proposal: null }),
  );
  host.agentAccess.revokeSession(owner.agentId);
  const digest = (await load()).draft!.previewDigest!;
  const ask = { workspaceId, draftId, revision: 1, digest, requestedActions: ["open"] };
  expect((await peer.command("plugin.propose", ask)).error?.code).toBe("not_found");
  const review = await client.command("plugin.propose", ask);
  expect(review.status).toBe("accepted");
  const proposalId = review.result!.proposalId!;
  expect((await load()).proposal).toMatchObject({ ...ask, proposalId });
  await expect(peer.plugins!.proposal(workspaceId, proposalId)).rejects.toThrow();
  const scope = { workspaceId, digest, expectedGeneration: 0 };
  const prepared = await client.command("plugin.prepare", { ...scope, proposalId });
  expect(prepared.status).toBe("accepted");
  expect(
    (await client.command("plugin.activate", { ...scope, operationId: prepared.result!.operationId! })).status,
  ).toBe("accepted");
  expect(await load()).toMatchObject({ proposal: null, installation: { generation: 1, digest, actions: ["open"] } });
});

it("delivers author activity and a safe interactive sample beyond a turn without leaking files to peers", async () => {
  const { host, workspaceId, api, agent, client } = await fixture({ pluginScripts: reviewRuntime() });
  const owner = await agent("ask");
  const peer = await agent("ask");
  const load = () => api.activity(workspaceId, owner.agentId);
  expect((await load()).draft).toBeNull();
  const { result } = await owner.command("plugin.draft.create", { workspaceId, title: "Review changes" });
  const draftId = result!.draftId!;
  const { blobId } = await owner.plugins!.upload(workspaceId, draftId, reviewSource("Tests"));
  await owner.command("plugin.draft.checkpoint", {
    draftId,
    workspaceId,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  await waitForBuild(async () => expect((await load()).draft?.status).toBe("ready"));
  await expect(peer.plugins!.activity(workspaceId, owner.agentId)).rejects.toThrow();
  const digest = (await load()).draft!.previewDigest!;
  const interactive = (await load()).run!;
  const test = await owner.command("plugin.preview.start", { workspaceId, draftId, revision: 1, mode: "sample" });
  expect(test.result?.runId).not.toBe(interactive.runId);
  expect((await load()).run?.frame).toEqual(interactive.frame);
  const allowed = await owner.command("plugin.propose", {
    workspaceId,
    draftId,
    revision: 1,
    digest,
    requestedActions: ["open"],
  });
  expect(allowed.status).toBe("accepted");
  host.agentAccess.revokeSession(owner.agentId);
  const snapshot = await load();
  expect(snapshot.proposal?.source).toBe("workspace.changes.read");
  expect(snapshot.buildHistory?.[0]?.steps.map((step) => step.status)).toEqual([
    "queued",
    "checking",
    "building",
    "sampling",
    "ready",
  ]);
  expect(JSON.stringify(snapshot)).not.toContain("work.ts");
  const frame = snapshot.run!.frame!;
  const control = frame.root.kind === "panel" && frame.root.children[0];
  if (!control || control.kind !== "toggle") throw new Error("Missing switch");
  const change = await client.command("plugin.input", {
    workspaceId,
    instance: frame.instance,
    generation: frame.generation,
    revision: frame.revision,
    event: control.event,
    value: true,
  });
  expect(change.status).toBe("accepted");
  await vi.waitFor(async () => expect((await load()).run?.frame?.revision).toBe(2), { timeout: 5000 });
  const scope = { workspaceId, digest, expectedGeneration: 0 };
  const prepare = await client.command("plugin.prepare", { ...scope, proposalId: snapshot.proposal!.proposalId });
  await client.command("plugin.activate", { ...scope, operationId: prepare.result!.operationId! });
  expect(await load()).toMatchObject({ installation: { digest, status: "active" }, proposal: null });
  const deleted = await client.command("plugin.draft.delete", {
    workspaceId,
    agentId: owner.agentId,
    draftId,
    revision: 1,
  });
  expect(deleted.status).toBe("accepted");
  expect((await load()).draft).toBeNull();
  expect((await api.list(workspaceId)).items.find((i) => i.installationId === draftId)).toMatchObject({
    status: "active",
    digest,
  });
}, 20000);

it("cancels a build, retries the same revision and forks an independent copy", async () => {
  const { workspaceId, client, api } = await fixture({ pluginScripts: reviewRuntime() });
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "A" })).result!.draftId!;
  const scope = { workspaceId, draftId };
  const source = reviewSource("Review");
  const { blobId } = await api.upload(workspaceId, draftId, source);
  await client.command("plugin.draft.checkpoint", {
    ...scope,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  const cancel = await client.command("plugin.draft.cancel", { ...scope, revision: 1 });
  expect(cancel.status).toBe("accepted");
  expect((await api.draft(workspaceId, draftId)).status).toBe("cancelled");
  const retried = await client.command("plugin.draft.retry", { ...scope, revision: 1 });
  expect(retried.status).toBe("accepted");
  const fork = await client.command("plugin.draft.fork", { ...scope, revision: 1, title: "B" });
  expect(fork.status).toBe("accepted");
  const copy = fork.result!.draftId!;
  expect(copy).not.toBe(draftId);
  await vi.waitFor(
    async () => {
      expect((await api.draft(workspaceId, copy)).status).toBe("ready");
      expect((await api.draft(workspaceId, draftId)).status).toBe("ready");
    },
    { timeout: 10000 },
  );
  const [a, b] = await Promise.all([api.draft(workspaceId, draftId), api.draft(workspaceId, copy)]);
  expect(a.status).toBe("ready");
  expect(a.previewDigest).toBe(b.previewDigest);
  expect(a.runId).not.toBe(b.runId);
  const attempts = (await api.draftActivity(workspaceId, draftId)).buildHistory!;
  expect(attempts).toHaveLength(2);
  expect(attempts[0]?.revision).toBe(1);
  expect(attempts[0]?.steps.at(-1)?.status).toBe("ready");
  expect(attempts[0]?.changes).toBeUndefined();
  expect(attempts[1]?.steps.at(-1)?.status).toBe("cancelled");
  expect((await api.list(workspaceId)).items).toHaveLength(1);
}, 20000);

it("persists only observed phases and file counts and removes them with the draft", async () => {
  const { workspaceId, api, client, host, restart } = await fixture({ pluginScripts: reviewRuntime() });
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Record" })).result!.draftId!;
  const activity = () => api.draftActivity(workspaceId, draftId);
  expect((await activity()).buildHistory).toEqual([]);
  const save = async (baseRevision: number, body: string) => {
    const { blobId } = await api.upload(workspaceId, draftId, body);
    const receipt = await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    expect(receipt.status).toBe("accepted");
    await waitForBuild(async () => expect(["ready", "failed"]).toContain((await activity()).draft?.status));
  };
  for (let n = 0; n < 6; n++) await save(n, n === 4 ? "{" : reviewSource(`private ${n}`));
  const timeline = (await activity()).buildHistory!;
  expect(timeline.map((entry) => entry.revision)).toEqual([6, 5, 4, 3, 2]);
  expect(timeline[0]?.changes).toEqual({ saved: 1, removed: 0, fileIndex: 0 });
  expect(timeline[1]?.steps.map((step) => step.status)).toEqual(["queued", "checking", "building", "failed"]);
  expect(timeline[0]?.steps.map((step) => step.status)).toEqual([
    "queued",
    "checking",
    "building",
    "sampling",
    "ready",
  ]);
  expect(timeline[0]?.steps.every((step) => step.at > 0)).toBe(true);
  expect(JSON.stringify(timeline)).not.toMatch(/private|\.tsx/);
  expect(host.repo.plugins.record(workspaceId, "buildHistory", draftId)?.data).toEqual(timeline);
  const other = (await client.command("plugin.draft.create", { workspaceId, title: "Remove" })).result!.draftId!;
  const { blobId } = await api.upload(workspaceId, other, "{}");
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId: other,
    baseRevision: 0,
    files: [{ path: "a.ts", blobId }],
    deletes: [],
  });
  expect(host.repo.plugins.record(workspaceId, "buildHistory", other)).toBeTruthy();
  expect((await client.command("plugin.draft.delete", { workspaceId, draftId: other, revision: 1 })).status).toBe(
    "accepted",
  );
  expect(host.repo.plugins.record(workspaceId, "buildHistory", other)).toBeNull();
  await restart();
  expect((await activity()).buildHistory).toEqual(timeline);
}, 20000);

async function installedScriptFixture() {
  const f = await fixture({
    pluginScripts: { runtime: "quickjs-wasm-v1", execute: async () => ({ kind: "result", value: 1 }) },
  });
  const { client, api, workspaceId } = f;
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Saved review" })).result!
    .draftId!;
  const source =
    'import {defineAction,schema} from "ramulus"; export const meta={title:"Saved review",uses:[]}; export const count=defineAction({id:"count",uses:[],input:schema.object({}),output:schema.integer(),run(){return 1}});';
  const { blobId } = await api.upload(workspaceId, draftId, source);
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.ts", blobId }],
    deletes: [],
  });
  await vi.waitFor(async () => expect((await api.draft(workspaceId, draftId)).status).toBe("ready"), {
    timeout: 15000,
  });
  const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
  const approve = async (expectedGeneration: number, restore = false) => {
    const scope = { workspaceId, digest, expectedGeneration };
    const proposal = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      revision: 1,
      digest,
      requestedActions: ["count"],
    });
    const prepared = await client.command("plugin.prepare", {
      ...scope,
      proposalId: proposal.result!.proposalId!,
      ...(restore ? { retainedData: "restore" as const } : {}),
    });
    if (!prepared.result?.operationId) return prepared;
    return client.command("plugin.activate", { ...scope, operationId: prepared.result.operationId });
  };
  expect((await approve(0)).status).toBe("accepted");
  return Object.assign(f, { installationId: draftId, approve });
}

it("replays a deletion before serving an old Host backup and locks only the affected installation on an ambiguous restore", async () => {
  const { client, api, workspaceId, host, git, restart, installationId } = await installedScriptFixture();
  const scope = { workspaceId, installationId };
  const details = () => api.details(workspaceId, installationId);
  const key = {
    workspace: workspaceId,
    installation: installationId,
    subject: "local-operator",
    key: "view.1.open.includeTests",
  };
  host.repo.write(() => host.repo.plugins.setState(key, 0, "true"));
  expect((await details()).storedBytes).toBeGreaterThan(0);
  const original = host.repo.db.name;
  const prior = join(git, "before.db");
  await host.repo.db.backup(prior);
  const remove = { ...scope, expectedGeneration: 1 };
  const receipt = await client.command("plugin.data.delete", remove);
  expect(receipt.status).toBe("accepted");
  expect(await client.command("plugin.data.delete", remove, receipt.commandId)).toEqual(receipt);
  const journal = join(dirname(original), "plugin-deletions-v1");
  const marker = join(journal, readdirSync(journal)[0]!);
  const restore = () => copyFileSync(prior, original);
  await restart(restore);
  expect(await details()).toMatchObject({ storedBytes: 0, preferences: {} });
  expect((await details()).installation.dataLocked).toBeUndefined();
  // From the same backup, lose the final rename as well. Hide the data
  // until the interrupted operation has been explicitly confirmed.
  await restart(() => {
    restore();
    renameSync(marker, `${marker}.pending`);
  });
  const page = await api.list(workspaceId);
  expect(page.items.find((x) => x.installationId === installationId)).toMatchObject({
    dataLocked: true,
    unavailable: "incompatible_contract",
  });
  expect(page.items.find((x) => x.installationId === builtinRankingId)?.unavailable).toBeUndefined();
  const locked = await details();
  expect(locked.installation.dataLocked).toBe(true);
  expect(locked.preferences).toBeUndefined();
  expect(locked.storedBytes).toBeGreaterThan(0);
  expect(
    (await client.command("plugin.invoke", { ...scope, generation: 1, actionId: "count", input: {}, resourceRefs: [] }))
      .error?.code,
  ).toBe("state_conflict");
  expect((await client.command("plugin.data.delete", remove)).status).toBe("accepted");
  await restart();
  expect((await details()).installation.dataLocked).toBeUndefined();
  expect((await details()).storedBytes).toBe(0);
}, 30000);

it.each([false, true])(
  "keeps an uninstalled private plugin retired after restoring a pre-uninstall backup (delete=%s)",
  async (deleteData) => {
    const f = await installedScriptFixture();
    const { client, api, workspaceId, git, restart, installationId, approve } = f;
    const scope = { workspaceId, installationId };
    const key = {
      workspace: workspaceId,
      installation: installationId,
      subject: "local-operator",
      key: "view.1.open.includeTests",
    };
    f.host.repo.write(() => f.host.repo.plugins.setState(key, 0, "true"));
    const view = () => api.details(workspaceId, installationId);
    const bytes = (await view()).storedBytes;
    expect(bytes).toBeGreaterThan(0);
    const file = f.host.repo.db.name;
    const backup = join(git, "active.db");
    await f.host.repo.db.backup(backup);
    const remove = { ...scope, expectedGeneration: 1, deleteData };
    const receipt = await client.command("plugin.uninstall", remove);
    expect(receipt.status).toBe("accepted");
    expect(await client.command("plugin.uninstall", remove, receipt.commandId)).toEqual(receipt);
    await restart(() => copyFileSync(backup, file));
    const page = await api.list(workspaceId);
    expect(page.items.some((item) => item.installationId === installationId)).toBe(false);
    expect(page.retained?.find((item) => item.installationId === installationId)?.storedBytes ?? 0).toBe(
      deleteData ? 0 : bytes,
    );
    await expect(view()).rejects.toThrow();
    const stale = await client.command("plugin.invoke", {
      ...scope,
      generation: 1,
      actionId: "count",
      input: {},
      resourceRefs: [],
    });
    expect(stale.status).toBe("rejected");
    await restart();
    if (!deleteData) expect((await approve(2)).error?.code).toBe("consent_expired");
    const replacement = await approve(2, !deleteData);
    expect(replacement.status).toBe("accepted");
    expect(await view()).toMatchObject({ installation: { generation: 3 }, storedBytes: deleteData ? 0 : bytes });
    await restart();
    expect(await view()).toMatchObject({ installation: { generation: 3 }, storedBytes: deleteData ? 0 : bytes });
  },
  30000,
);

it.each([true, false])(
  "requires the same uninstall choice after interruption (delete=%s)",
  async (deleteData) => {
    const f = await installedScriptFixture();
    const { workspaceId, client, api, restart, installationId } = f;
    const scope = { workspaceId, installationId, expectedGeneration: 1 };
    const db = f.host.repo.db;
    const original = db.name;
    const backup = join(f.git, "active.db");
    const key = {
      workspace: workspaceId,
      installation: installationId,
      subject: "local-operator",
      key: "view.1.open.includeTests",
    };
    f.host.repo.write(() => f.host.repo.plugins.setState(key, 0, "true"));
    await db.backup(backup);
    const uninstall = (erase: boolean) => client.command("plugin.uninstall", { ...scope, deleteData: erase });
    expect((await uninstall(deleteData)).status).toBe("accepted");
    const dir = join(dirname(original), "plugin-deletions-v1");
    const marker = join(dir, readdirSync(dir)[0]!);
    await restart(() => {
      copyFileSync(backup, original);
      renameSync(marker, `${marker}.pending`);
    });
    const details = () => api.details(workspaceId, installationId);
    expect((await details()).installation.dataLocked).toBe(true);
    expect((await uninstall(!deleteData)).error?.code).toBe("state_conflict");
    expect((await client.command("plugin.data.delete", scope)).error?.code).toBe("state_conflict");
    expect((await client.command("plugin.pin", { ...scope, pinned: true })).error?.code).toBe("state_conflict");
    expect((await details()).storedBytes).toBeGreaterThan(0);
    expect((await uninstall(deleteData)).status).toBe("accepted");
    await restart(() => renameSync(marker, `${marker}.pending`)); // SQLite commit survived but promotion did not.
    expect(readdirSync(dir)).toHaveLength(1);
    expect(readdirSync(dir)[0]).not.toContain(".pending");
    expect((await api.list(workspaceId)).items.map((item) => item.installationId)).not.toContain(installationId);
    expect(f.host.repo.plugins.state(key)?.value).toBe(deleteData ? undefined : "true");
  },
  30000,
);

it.runIf(supportsDarwinRuntime())(
  "rebuilds an interrupted sample from the exact source after a corrupt install, preserving approvals and disabled state",
  async () => {
    const f = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const { host, workspaceId, client, api, restart } = f;
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Repair" })).result!.draftId!;
    const scope = { workspaceId, draftId };
    const source = `import {defineAction,schema} from "ramulus";
export const meta={title:"Repair",uses:[]};
export const count=defineAction({id:"count",uses:[],input:schema.object({}),output:schema.integer(),run(){return 4}});`;
    const { blobId } = await api.upload(workspaceId, draftId, source);
    await client.command("plugin.draft.checkpoint", {
      ...scope,
      baseRevision: 0,
      files: [{ path: "plugin.ts", blobId }],
      deletes: [],
    });
    const ready = async () =>
      vi.waitFor(async () => expect((await api.draft(workspaceId, draftId)).status).toBe("ready"), { timeout: 15000 });
    await ready();
    const initial = await api.draft(workspaceId, draftId);
    const digest = initial.previewDigest!;
    const activate = async (expectedGeneration: number) => {
      const proposal = await client.command("plugin.propose", {
        ...scope,
        digest,
        revision: 1,
        requestedActions: ["count"],
      });
      const approval = { workspaceId, digest, expectedGeneration };
      const op = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
      return client.command("plugin.activate", { ...approval, operationId: op.result!.operationId! });
    };
    expect((await activate(0)).status).toBe("accepted");
    const { repo } = host;
    const program = repo.plugins.records("program", workspaceId)[0]!;
    repo.write(() => repo.plugins.saveRecord({ ...program, data: "altered" }));
    expect((await api.draftActivity(workspaceId, draftId)).draft?.previewDigest).toBeUndefined();
    await restart();
    const activity = await api.draftActivity(workspaceId, draftId);
    expect(activity).toMatchObject({
      proposal: null,
      run: null,
      draft: { status: "interrupted", revision: 1, diagnostic: { code: "digest_mismatch", retry: "refresh" } },
      installation: { generation: 2, status: "quarantined" },
    });
    expect((await api.drafts(workspaceId)).items[0]?.status).toBe("interrupted");
    expect((await api.details(workspaceId, draftId)).authoring).toEqual({ draftId });
    expect((await client.command("plugin.draft.retry", { ...scope, revision: 1 })).status).toBe("accepted");
    await ready();
    const repaired = await api.draftActivity(workspaceId, draftId);
    expect(repaired.draft).toMatchObject({ sourceDigest: initial.sourceDigest, revision: 1, previewDigest: digest });
    expect(repaired.buildHistory?.map((b) => [b.revision, b.steps.at(-1)?.status])).toEqual([
      [1, "ready"],
      [1, "ready"],
    ]);
    expect(repaired.installation).toMatchObject({ generation: 2, status: "quarantined" });
    expect((await activate(2)).status).toBe("accepted");
    const identity = { workspaceId, installationId: draftId };
    expect((await api.details(workspaceId, draftId)).installation).toMatchObject({ status: "disabled", generation: 3 });
    expect((await client.command("plugin.enable", { ...identity, expectedGeneration: 3 })).status).toBe("accepted");
    await restart();
    const call = await client.command("plugin.invoke", {
      ...identity,
      generation: 4,
      actionId: "count",
      resourceRefs: [],
      input: {},
    });
    await vi.waitFor(async () => expect((await api.run(workspaceId, call.result!.runId!)).result).toBe(4), {
      timeout: 10000,
    });

    // Detect the bad program, then lose the immutable record between
    // detection and retry. Restart must preserve the original expectation.
    f.host.repo.write(() => f.host.repo.plugins.saveRecord({ ...program, data: "altered" }));
    await restart();
    expect((await api.draft(workspaceId, draftId)).status).toBe("interrupted");
    const stored = f.host.repo.plugins.record(workspaceId, "draft", draftId)!;
    expect(stored.data).toHaveProperty("repairBuild");
    expect((await api.draftActivity(workspaceId, draftId)).draft).not.toHaveProperty("repairBuild");
    const buildId = `${draftId}.1`;
    f.host.repo.write(() => {
      f.host.repo.plugins.eraseRecord(workspaceId, "build", buildId);
      f.host.repo.plugins.saveRecord({ ...stored, data: { ...(stored.data as PluginDraft), status: "cancelled" } });
    });
    await restart();
    expect((await client.command("plugin.draft.retry", { ...scope, revision: 1 })).status).toBe("accepted");
    await vi.waitFor(async () =>
      expect(await api.draft(workspaceId, draftId)).toMatchObject({
        status: "failed",
        diagnostic: { code: "digest_mismatch", retry: "edit" },
      }),
    );
    expect(f.host.repo.plugins.record(workspaceId, "build", buildId)).toBeNull();
    expect((await client.command("plugin.draft.retry", { ...scope, revision: 1 })).error?.code).toBe("digest_mismatch");
    // A new checkpoint can use the same sources, with a fresh build and review.
    expect(
      (
        await client.command("plugin.draft.checkpoint", {
          ...scope,
          baseRevision: 1,
          files: [{ path: "plugin.ts", blobId }],
          deletes: [],
        })
      ).status,
    ).toBe("accepted");
    await ready();
    expect(await api.draft(workspaceId, draftId)).toMatchObject({ revision: 2, previewDigest: digest });
    expect(f.host.repo.plugins.record(workspaceId, "build", buildId)).toBeNull();
  },
  48000,
);

async function recoveryFixture(options: Partial<HostOptions> = {}) {
  const execute = vi.fn<PluginScriptRuntime["execute"]>(async () => ({ kind: "result", value: 2 }));
  const scripts: PluginScriptRuntime = { runtime: "quickjs-wasm-v1", execute };
  const f = await fixture({ ...options, pluginScripts: scripts });
  const reporter = { id: "agent:assistant", kind: "agent" as const, session: "turn", readOnly: false };
  const { host, workspaceId } = f;
  const { repo } = host;
  const actor = { id: "local-operator", kind: "operator" as const, readOnly: false, session: "local-operator" };
  const catalog = new PluginCatalogService(
    new PluginContext({
      repo,
      hostId: "h",
      dataEpoch: "e",
      now: options.runtime?.now ?? Date.now,
      resolve: (id) => (id === actor.id ? actor : id === reporter.id ? reporter : null),
      watchAgent: (id, check) => host.agentAccess.watchSession(id, check),
      readChanges: async () => [],
      scripts,
      build: async () => {
        throw Error();
      },
    }),
  );
  function seed(
    id: string,
    generation: number,
    options: {
      pinned?: boolean;
      disabled?: boolean;
      grant?: boolean;
      extra?: boolean;
      damage?: "missing" | "altered";
      state?: ScriptPlan["state"];
      subjects?: string[];
    } = {},
  ) {
    const name = `program-${generation}`;
    const action = (id: string) =>
      PluginAction.parse({
        id,
        input: { kind: "object", properties: {} },
        output: { kind: "integer" },
        effects: ["read"],
        uses: options.state ? ["state.read"] : [],
        optionalUses: [],
        slots: ["cli"],
        examples: [],
        entries: [{ kind: "script", id: "private-script", path: "plugin.ts", export: id, requires: [] }],
      });
    const actions = [action("count"), ...(options.extra ? [action("extra")] : [])];
    const script: ScriptPlan = {
      runtime: scripts.runtime,
      view: false,
      programDigest: digestOf(name),
      ...(options.state ? { state: options.state } : {}),
      actions,
    };
    const digest = digestOf(JSON.stringify(script));
    repo.write(() => {
      if (options.damage !== "missing")
        repo.plugins.saveRecord({
          workspace: workspaceId,
          kind: "program",
          id: `${id}.${script.programDigest}`,
          owner: actor.id,
          data: options.damage ? "corrupt" : name,
        });
      catalog.save(
        {
          script,
          subjects: options.subjects ?? (options.grant ? [actor.id, "agent:removed"] : [actor.id]),
          installation: {
            entry: "script",
            origin: "private",
            installationId: id,
            workspaceId,
            title: "Count",
            generation,
            digest,
            status: options.disabled ? "disabled" : "active",
            actions: actions.map((a) => a.id),
            pinned: !!options.pinned,
          },
        },
        generation - 1,
        `save-${id}-${generation}`,
      );
    });
    return digest;
  }
  return Object.assign(f, { execute, seed, reporter, catalog });
}

it("ignores revoked reports and cannot substitute an Agent for an expired approving session", async () => {
  const { host, workspaceId, catalog, reporter, seed, execute } = await recoveryFixture();
  const subjects = ["browser:expired", reporter.id];
  for (const id of ["at-start", "while-running"]) {
    seed(id, 1, { subjects });
    seed(id, 2, { subjects, ...(id === "at-start" ? { damage: "altered" as const } : {}) });
  }
  const original = catalog.lookup(reporter, workspaceId, "while-running");
  const inactive = { ...reporter, session: "prior-turn" };
  host.repo.write(() => {
    for (let i = 0; i < 3; i++) expect(catalog.report(inactive, original, false)).toBe(false);
    for (let i = 0; i < 3; i++) expect(catalog.report(reporter, original, false)).toBe(i === 2);
  });
  catalog.recover(() => {});
  for (const id of ["at-start", "while-running"]) {
    expect(catalog.lookup(reporter, workspaceId, id)).toMatchObject({
      subjects,
      installation: { status: "quarantined", generation: 3, digest: original.installation.digest },
    });
  }
  expect(execute).not.toHaveBeenCalled();
}, 30000);

it("reviews independent storage keys against live writes and preserves both versions across a rollback", async () => {
  const { client, api, workspaceId, host, seed, restart } = await recoveryFixture();
  const { repo } = host;
  const owner = "local-operator";
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Progress" })).result!.draftId!;
  const scope = { workspaceId, installationId: draftId };
  const first = seed(draftId, 1, { state: { pages: 0, progress: 0 } });
  const installation = repo.plugins.record(workspaceId, "installation", draftId)!.data as { script: ScriptPlan };
  const script = { ...installation.script, state: { pages: 0, progress: false }, stateKeys: { progress: "done" } };
  const digest = digestOf(JSON.stringify(script));
  const field = (key: string) => ({
    subject: owner,
    workspace: workspaceId,
    installation: draftId,
    key: `private.1.${key}`,
  });
  const set = (key: string, rev: number, value: string) =>
    repo.write(() => repo.plugins.setState(field(key), rev, value));
  repo.write(() => {
    const draft = repo.plugins.record(workspaceId, "draft", draftId)!;
    repo.plugins.saveRecord({
      ...draft,
      data: { ...(draft.data as PluginDraft), revision: 2, status: "ready", previewRevision: 2, previewDigest: digest },
    });
    repo.plugins.saveRecord(
      { workspace: workspaceId, owner, kind: "build", id: `${draftId}.2`, data: { ok: true, digest, script } },
      true,
    );
  });
  set("progress", 0, "5");
  set("pages", 0, "1");
  const p = await client.command("plugin.propose", {
    workspaceId,
    draftId,
    digest,
    revision: 2,
    requestedActions: ["count"],
  });
  const proposalId = p.result!.proposalId!;
  const read = () => api.proposal(workspaceId, proposalId);
  const change = (await read()).stateChange!;
  expect(change).toMatchObject({ hidden: ["progress"], visible: ["progress"], renamed: [] });
  expect((await api.draftActivity(workspaceId, draftId)).proposal?.stateChange).toEqual(change);
  const lock = vi.spyOn(repo.plugins, "stateLocked").mockReturnValue(true);
  try {
    const locked = await api.draftActivity(workspaceId, draftId);
    expect(locked.installation?.dataLocked).toBe(true);
    expect(locked.proposal?.stateChange).toBeUndefined();
    expect(locked.proposal?.stateConflict).toBeUndefined();
    expect((await read()).stateConflict).toBeUndefined();
  } finally {
    lock.mockRestore();
  }
  const approval = { workspaceId, expectedGeneration: 1, digest };
  const params = { ...approval, proposalId, acceptStateKeys: true as const };
  expect((await client.command("plugin.prepare", params)).error?.code).toBe("consent_expired");
  set("progress", 1, "10");
  expect((await client.command("plugin.prepare", { ...params, stateReview: change.review })).error?.code).toBe(
    "state_conflict",
  );
  const stateReview = (await read()).stateChange!.review;
  expect(stateReview).not.toBe(change.review);
  const op = await client.command("plugin.prepare", { ...params, stateReview });
  expect(op.status).toBe("accepted");
  expect((await client.command("plugin.activate", { ...approval, operationId: op.result!.operationId! })).status).toBe(
    "accepted",
  );
  const details = () => api.details(workspaceId, draftId);
  expect(await details()).toMatchObject({
    privateState: { pages: 1, progress: false },
    preservedState: { progress: 10 },
  });
  set("done", 0, "true");
  set("pages", 1, "3");
  const history = (await details()).history[0]!;
  expect(history.rollbackUnavailable).toBeUndefined();
  const undo = { ...scope, expectedGeneration: 2, generation: 1, digest: first };
  expect((await client.command("plugin.rollback", undo)).error?.code).toBe("consent_expired");
  expect((await client.command("plugin.rollback", { ...undo, stateReview: history.stateChange!.review })).status).toBe(
    "accepted",
  );
  set("progress", 2, "20");
  await restart();
  expect(await details()).toMatchObject({ privateState: { pages: 3, progress: 20 }, preservedState: { done: true } });
}, 30000);

it("checks active private bytes on reopen, restores only a compatible version and never starts a guest", async () => {
  const { seed, workspaceId, api, client, restart, execute } = await recoveryFixture();
  const id = "restore-on-start";
  const good = seed(id, 1, { grant: true });
  seed(id, 2, { damage: "altered" });
  seed(id, 3, { damage: "missing" });
  seed("fixed", 1);
  seed("fixed", 2, { pinned: true, damage: "missing" });
  seed("off", 1, { disabled: true, damage: "missing" });
  seed("healthy", 1);
  seed("broken", 1, { damage: "altered" });
  seed("changed", 1, { extra: true });
  seed("changed", 2, { damage: "missing" });
  await restart();
  const details = await api.details(workspaceId, id);
  expect(details.installation).toMatchObject({ generation: 4, digest: good, status: "active", restoredGeneration: 1 });
  expect(details.agents).toEqual([]);
  expect(details.history).toEqual([]);
  const items = (await api.list(workspaceId)).items;
  const find = (id: string) => items.find((i) => i.installationId === id);
  expect(find(id)).toMatchObject({ restoredGeneration: 1, generation: 4, status: "active" });
  expect(find("fixed")).toMatchObject({ pinned: true, generation: 3, status: "quarantined" });
  expect(find("off")).toMatchObject({ generation: 1, status: "disabled" });
  expect(find("healthy")).toMatchObject({ generation: 1, status: "active" });
  expect(find("broken")).toMatchObject({ generation: 2, status: "quarantined" });
  expect(find("changed")).toMatchObject({ generation: 3, status: "quarantined" });
  const older = (await api.details(workspaceId, "changed")).history[0]!;
  expect(older.rollbackUnavailable).toBe(true);
  const denied = await client.command("plugin.rollback", {
    workspaceId,
    installationId: "changed",
    expectedGeneration: 3,
    generation: 1,
    digest: older.digest,
  });
  expect(denied.status).toBe("rejected");
  await restart();
  expect((await api.details(workspaceId, id)).installation).toEqual(details.installation);
  expect(execute).not.toHaveBeenCalled();
  const run = await client.command("plugin.invoke", {
    workspaceId,
    installationId: id,
    generation: 4,
    actionId: "count",
    resourceRefs: [],
    input: {},
  });
  await vi.waitFor(async () => expect((await api.run(workspaceId, run.result!.runId!)).result).toBe(2));
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute.mock.calls[0]?.[0].program).toBe("program-1");
}, 30000);

it("serializes actions per instance without blocking unrelated guests or starting cancelled work", async () => {
  const { seed, workspaceId, api, client, execute, host } = await recoveryFixture();
  const pending: Array<{ signal: AbortSignal; finish: () => void }> = [];
  execute.mockImplementation(async ({ signal }) => {
    await new Promise<void>((finish) => pending.push({ signal, finish }));
    return { kind: "result", value: 2 };
  });
  for (const id of ["alpha", "beta", "gamma", "delta", "epsilon"]) seed(id, 1, { extra: true });
  const start = async (installationId: string, actionId = "count") => {
    const receipt = await client.command("plugin.invoke", {
      workspaceId,
      installationId,
      actionId,
      generation: 1,
      resourceRefs: [],
      input: {},
    });
    expect(receipt.status).toBe("accepted");
    return receipt.result!.runId!;
  };
  const state = async (id: string) => (await api.run(workspaceId, id)).status;
  try {
    const first = await start("alpha");
    const cancelled = await start("alpha", "extra");
    const next = await start("alpha", "extra");
    const other = await start("beta");
    await start("gamma");
    await start("delta");
    const fifth = await start("epsilon");
    expect(await state(first)).toBe("running");
    expect(await state(cancelled)).toBe("queued");
    expect(await state(next)).toBe("queued");
    expect(await state(other)).toBe("running");
    expect(await state(fifth)).toBe("queued");
    expect(pending).toHaveLength(4);
    expect((await client.command("plugin.cancel", { workspaceId, runId: cancelled })).status).toBe("accepted");
    pending[1]!.finish();
    await vi.waitFor(async () => expect(await state(fifth)).toBe("running"));
    expect(await state(next)).toBe("queued");
    pending[0]!.finish();
    await vi.waitFor(async () => expect(await state(next)).toBe("running"));
    expect(await state(first)).toBe("succeeded");
    expect(await state(cancelled)).toBe("cancelled");
    expect(execute.mock.calls.map(([call]) => call.action.id)).toEqual([
      "count",
      "count",
      "count",
      "count",
      "count",
      "extra",
    ]);
    const last = await start("alpha");
    expect(await state(last)).toBe("queued");
    expect(
      (await client.command("plugin.disable", { workspaceId, installationId: "alpha", expectedGeneration: 1 })).status,
    ).toBe("accepted");
    expect(pending[5]!.signal.aborted).toBe(true);
    expect(await state(last)).toBe("cancelled");
    for (const job of pending) job.finish();
    await vi.waitFor(() => expect(host.pluginService.activeResources().jobs).toBe(0));
    expect(execute).toHaveBeenCalledTimes(6);
    expect(await state(next)).toBe("cancelled");
  } finally {
    for (const job of pending) job.finish();
  }
}, 30000);

it("searches past the displayed history without exposing retired state or reverting newer writes", async () => {
  const { seed, host, workspaceId, restart, api, execute } = await recoveryFixture();
  const good = seed("deep", 1, { grant: true, state: { count: 0 } });
  for (const id of ["deep", "pause"]) {
    for (let n = id === "deep" ? 2 : 1; n <= 13; n++) seed(id, n, { state: { count: 0, retired: false } });
    seed(id, 14, { state: { count: 0, latest: true }, damage: "altered" });
    host.repo.write(() => {
      const address = { workspace: workspaceId, installation: id, subject: "local-operator" };
      for (const [field, value] of [
        ["count", "9"],
        ["latest", "false"],
        ["retired", "true"],
      ] as const)
        host.repo.plugins.setState({ ...address, key: `private.1.${field}` }, 0, value);
    });
    expect((await api.details(workspaceId, id)).history).toHaveLength(10);
  }
  await restart();
  expect(await api.details(workspaceId, "deep")).toMatchObject({
    installation: { generation: 15, digest: good, status: "active", restoredGeneration: 1 },
    agents: [],
    privateState: { count: 9 },
    preservedState: { retired: true, latest: false },
  });
  expect(await api.details(workspaceId, "pause")).toMatchObject({
    installation: { generation: 15, status: "quarantined" },
    privateState: { count: 9, latest: false },
    preservedState: { retired: true },
  });
  expect(execute).not.toHaveBeenCalled();
}, 30000);

it("isolates damaged activation records without losing another recovery candidate", async () => {
  const { seed, host, workspaceId, restart, api, execute } = await recoveryFixture();
  for (const id of ["partial", "no-proof"]) {
    seed(id, 1);
    seed(id, 2);
    seed(id, 3, { damage: "missing" });
    host.repo.write(() => {
      const key = id === "partial" ? "partial.2" : "no-proof.3";
      const result = host.repo.db
        .stmt("UPDATE plugin_records SET data='{' WHERE workspace=? AND kind='activation' AND id=?")
        .run(workspaceId, key);
      expect(result.changes).toBe(1);
    });
  }
  await restart();
  expect(await api.details(workspaceId, "partial")).toMatchObject({
    installation: { generation: 4, status: "active", restoredGeneration: 1 },
    history: [],
  });
  expect((await api.details(workspaceId, "no-proof")).installation).toMatchObject({
    generation: 4,
    status: "quarantined",
  });
  expect(execute).not.toHaveBeenCalled();
}, 30000);

it("counts guest budgets but never pool pressure, missing isolation or Host deadlines toward recovery", async () => {
  const { seed, workspaceId, api, client, execute, restart } = await recoveryFixture();
  const id = "guest-budget";
  const old = seed(id, 1);
  seed(id, 2);
  async function fail(error: Error) {
    const { seq } = await api.list(workspaceId);
    execute.mockRejectedValueOnce(error);
    const run = await client.command("plugin.invoke", {
      workspaceId,
      installationId: id,
      generation: 2,
      actionId: "count",
      resourceRefs: [],
      input: {},
    });
    expect(run.status).toBe("accepted");
    await vi.waitFor(async () =>
      expect(await api.run(workspaceId, run.result!.runId!)).toMatchObject({
        status: "failed",
        diagnostic: { code: error.message },
      }),
    );
    const { events } = await api.changes(workspaceId, seq);
    expect(
      events
        .filter(
          (event) =>
            event.type === "plugin.run.changed" &&
            event.resourceId === run.result!.runId &&
            ["succeeded", "failed", "cancelled"].includes(event.status),
        )
        .map((event) => event.status),
    ).toEqual(["failed"]);
  }
  await fail(new Error("quota_exceeded"));
  await fail(new Error("isolation_unavailable"));
  await fail(new Error("runner_timeout"));
  await fail(new Error("interrupted"));
  await fail(new ScriptBudgetError("quota_exceeded"));
  await fail(new ScriptBudgetError("runner_timeout"));
  expect((await api.details(workspaceId, id)).installation.generation).toBe(2);
  await fail(new ScriptBudgetError("quota_exceeded"));
  await restart();
  expect((await api.details(workspaceId, id)).installation).toMatchObject({
    generation: 3,
    status: "active",
    digest: old,
    restoredGeneration: 1,
  });
}, 30000);

it("recovers only once after three consecutive package failures, keeping current state and grants", async () => {
  const recovery = await recoveryFixture();
  const { host, workspaceId, api, restart, seed, catalog } = recovery;
  const { repo } = host;
  const actor = { id: "local-operator", kind: "operator" as const, readOnly: false, session: "local-operator" };
  const id = "private-restore";
  const original = seed(id, 1, { grant: true });
  seed(id, 2);
  const v2 = catalog.lookup(actor, workspaceId, id);
  const state = { installation: id, workspace: workspaceId, subject: actor.id, key: "view.1.open.includeTests" };
  repo.write(() => {
    repo.plugins.setState(state, 0, "true");
    expect(catalog.report(actor, v2, false)).toBe(false);
    expect(catalog.report(actor, v2, true)).toBe(false);
    expect(catalog.report(actor, v2, false)).toBe(false);
    expect(catalog.report(actor, v2, false)).toBe(false);
    expect(catalog.report(actor, v2, false)).toBe(true);
  });
  const restored = catalog.lookup(actor, workspaceId, id);
  expect(restored.installation).toMatchObject({ generation: 3, digest: original, status: "active" });
  expect(restored.subjects).toEqual([actor.id]);
  expect(repo.plugins.state(state)?.value).toBe("true");
  expect(() => catalog.guard(actor, v2)).toThrow();
  repo.write(() => {
    expect(catalog.report(actor, v2, false)).toBe(false);
    for (let i = 0; i < 3; i++) expect(catalog.report(actor, restored, false)).toBe(i === 2);
  });
  await restart();
  const last = await api.details(workspaceId, id);
  expect(last.installation).toMatchObject({ generation: 4, status: "quarantined" });
  expect(recovery.host.repo.plugins.state(state)?.value).toBe("true");
}, 30000);

it("preserves a real rollback across a hundred setting changes and closes the history on uninstall", async () => {
  const { client, api, workspaceId, restart } = await fixture({ pluginScripts: reviewRuntime() });
  const { draftId } = (await client.command("plugin.draft.create", { workspaceId, title: "Long history" })).result!;
  const installationId = draftId!;
  const identity = { workspaceId, installationId };
  async function change(revision: number, expectedGeneration: number) {
    const source = reviewSource(`Revision ${revision}`);
    const { blobId } = await api.upload(workspaceId, installationId, source);
    const selected = { workspaceId, draftId: installationId };
    await client.command("plugin.draft.checkpoint", {
      ...selected,
      baseRevision: revision - 1,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    await vi.waitFor(
      async () => expect((await api.draft(workspaceId, installationId)).previewRevision).toBe(revision),
      { timeout: 6000 },
    );
    const digest = (await api.draft(workspaceId, installationId)).previewDigest!;
    const p = await client.command("plugin.propose", { ...selected, revision, digest, requestedActions: ["open"] });
    const args = { workspaceId, digest, expectedGeneration };
    const o = await client.command("plugin.prepare", { ...args, proposalId: p.result!.proposalId! });
    expect((await client.command("plugin.activate", { ...args, operationId: o.result!.operationId! })).status).toBe(
      "accepted",
    );
    return digest;
  }
  const first = await change(1, 0);
  const second = await change(2, 1);
  for (let generation = 2; generation < 104; generation++) {
    expect(
      (
        await client.command("plugin.pin", {
          ...identity,
          expectedGeneration: generation,
          pinned: generation % 2 === 0,
        })
      ).status,
    ).toBe("accepted");
  }
  await restart();
  const current = await api.details(workspaceId, installationId);
  expect(current.history).toMatchObject([{ generation: 1, digest: first }]);
  expect(
    (await client.command("plugin.rollback", { ...identity, expectedGeneration: 104, generation: 1, digest: first }))
      .status,
  ).toBe("accepted");
  expect((await api.details(workspaceId, installationId)).history).toMatchObject([{ generation: 104, digest: second }]);
  expect(
    (await client.command("plugin.uninstall", { ...identity, expectedGeneration: 105, deleteData: false })).status,
  ).toBe("accepted");
  await change(3, 106);
  expect((await api.details(workspaceId, installationId)).history).toEqual([]);
  expect(
    (await client.command("plugin.rollback", { ...identity, expectedGeneration: 107, generation: 1, digest: first }))
      .status,
  ).toBe("rejected");
}, 30000);

it("retains the TypeScript source and refuses a client-selected executor when isolation is unavailable", async () => {
  const { api, client, workspaceId } = await fixture();
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "No runtime" })).result!.draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, privateView);
  const payload = { workspaceId, draftId, baseRevision: 0, files: [{ path: "plugin.tsx", blobId }], deletes: [] };
  expect((await client.command("plugin.draft.checkpoint", payload)).status).toBe("accepted");
  await vi.waitFor(
    async () =>
      expect(await api.draft(workspaceId, draftId)).toMatchObject({
        revision: 1,
        status: "failed",
        diagnostic: { code: "isolation_unavailable" },
      }),
    { timeout: 12000 },
  );
  expect((await api.exportSource(workspaceId, draftId, 1)).files[0]?.source).toBe(privateView);
  expect((await api.capabilities()).features).not.toContain("draft-entry");
  expect((await client.command("plugin.draft.checkpoint", { ...payload, baseRevision: 1, files: [] })).status).toBe(
    "rejected",
  );
  expect((await api.draft(workspaceId, draftId)).previewRevision).toBeUndefined();
}, 20000);

const privateView = String.raw`import {Panel,Toggle,Meter,Button,Input,Select,defineAction,schema,type Context} from "ramulus";
export const meta={title:"Review",uses:["workspace.changes.read"]};
export const count=defineAction({
  id:"count",uses:["workspace.changes.read"],input:schema.object({staged:schema.boolean()}),
  output:schema.object({total:schema.integer({min:0})}),
  async run(ctx,args){const {files}=await ctx.workspace.changes();return {total:files.filter(f=>!args.staged||f.area==="staged").length};}
});
export default async function Review(ctx:Context){
  const filter=ctx.flag("includeTests",false);
  const {files}=await ctx.workspace.changes();
  const rows=files.filter(f=>filter.value||!/\.(test|spec)\./.test(f.path))
    .map(f=>({path:f.path,lines:(f.additions??0)+(f.deletions??0)})).sort((a,b)=>b.lines-a.lines);
  return <Panel title="Review">
    <Toggle label="Include tests" checked={filter.value} onChange={filter.set}/>
    <Button label="Reset" onClick={()=>filter.set(false)}/>
    <Input label="Filter" value="" onChange={v=>filter.set(v==="any")}/>
    <Select label="Scope" value={filter.value?"all":"main"} options={[{key:"all",label:"All"},{key:"main",label:"Main"}]} onChange={v=>filter.set(v==="all")}/>
    {rows.map(row=><Meter label={row.path} value={row.lines}/>)}
  </Panel>;
}`;

it("drains only admitted reads across hot updates and retires their callbacks immediately", async () => {
  let now = Date.now();
  const pending: Array<{ signal: AbortSignal; finish: () => void }> = [];
  let hold = false;
  const { api, client, host, workspaceId, restart, agent } = await fixture({
    runtime: { now: () => now },
    pluginScripts: {
      runtime: "quickjs-wasm-v1",
      async execute({ action, signal, files }) {
        if (hold && files.some((file) => file.path === "work.ts"))
          await new Promise<void>((finish) => pending.push({ signal, finish }));
        if (action.id === "count") return { kind: "result", value: { total: files.length } };
        return {
          kind: "view",
          expected: "review",
          flags: { includeTests: false },
          root: {
            kind: "panel",
            key: "root",
            title: "Review",
            children: [{ kind: "toggle", key: "tests", label: "Tests", checked: false, event: "toggle" }],
          },
        };
      },
    },
  });
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Review" })).result!.draftId!;
  const scope = { workspaceId, installationId: draftId };
  async function prepare(expectedGeneration: number, requestedActions = ["open", "count"]) {
    const source = privateView.replaceAll("Review", `Review${expectedGeneration}`);
    const { blobId } = await api.upload(workspaceId, draftId, source);
    const revision = expectedGeneration + 1;
    const saved = await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: expectedGeneration,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    expect(saved.status).toBe("accepted");
    const read = () => api.draft(workspaceId, draftId);
    await vi.waitFor(async () => expect((await read()).previewRevision).toBe(revision), { timeout: 10000 });
    const digest = (await read()).previewDigest!;
    const proposal = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      revision,
      digest,
      requestedActions,
    });
    const approval = { workspaceId, digest, expectedGeneration };
    const op = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
    const activation = { ...approval, operationId: op.result!.operationId! };
    return async (rollback = false) => {
      if (rollback) {
        expect(() =>
          host.repo.write(() => {
            host.pluginService.apply("local-operator", {
              type: "plugin.activate",
              commandId: "failed-activation",
              ...activation,
            });
            throw Error("abort activation");
          }),
        ).toThrow("abort activation");
        return;
      }
      const result = await client.command("plugin.activate", activation);
      expect(result.status).toBe("accepted");
    };
  }
  const invoke = async (generation: number, actionId = "count") => {
    const launched = await client.command("plugin.invoke", {
      ...scope,
      generation,
      actionId,
      resourceRefs: [],
      input: actionId === "count" ? { staged: false } : {},
    });
    expect(launched.status).toBe("accepted");
    return launched.result!.runId!;
  };
  const run = (id: string) => api.run(workspaceId, id);
  const ready = async (id: string) => {
    await vi.waitFor(async () => expect((await run(id)).status).toBe("succeeded"));
    return run(id);
  };
  try {
    await (await prepare(0))();
    const activate = await prepare(1);
    const { agentId } = await agent("ask");
    const review = () =>
      api.reviewTurnHook(workspaceId, {
        agentId,
        installationId: draftId,
        actionId: "count",
        input: { staged: true },
        maxRuns: 2,
        hours: 1,
      });
    const { handle, requestDigest } = await review();
    expect((await client.command("plugin.hook.approve", { workspaceId, handle, requestDigest })).status).toBe(
      "accepted",
    );
    const pendingReview = await review();
    const open = await invoke(1, "open");
    const frame = (await ready(open)).frame!;
    const toggle = frame.root.kind === "panel" && frame.root.children[0];
    if (!toggle || toggle.kind !== "toggle") throw Error("missing_toggle");
    const callbacks = host.pluginService.activeResources().callbacks;
    hold = true;
    const first = await invoke(1);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const queued = await invoke(1);
    expect((await run(queued)).status).toBe("queued");
    await activate(true);
    expect((await run(queued)).status).toBe("queued");
    expect((await run(open)).frame).toEqual(frame);
    expect(host.pluginService.activeResources()).toMatchObject({ callbacks, turnHooks: 1, automationReviews: 1 });
    await activate();
    expect(pending[0]!.signal.aborted).toBe(false);
    expect((await run(queued)).status).toBe("cancelled");
    expect((await run(open)).frame).toEqual(frame);
    expect(host.pluginService.activeResources()).toMatchObject({
      callbacks: callbacks - 1,
      turnHooks: 0,
      automationReviews: 0,
    });
    expect(await api.turnHooks(workspaceId)).toMatchObject([{ status: "paused", remaining: 2 }]);
    expect(
      (
        await client.command("plugin.hook.approve", {
          workspaceId,
          handle: pendingReview.handle,
          requestDigest: pendingReview.requestDigest,
        })
      ).error?.code,
    ).toBe("consent_expired");
    const input = { workspaceId, instance: open, generation: 1, revision: 1, event: toggle.event, value: true };
    expect((await client.command("plugin.input", input)).error?.code).toBe("stale_frame");
    hold = false;
    expect(await ready(await invoke(2))).toMatchObject({ generation: 2, result: { total: 1 } });
    pending[0]!.finish();
    expect(await ready(first)).toMatchObject({ generation: 1, result: { total: 1 } });
    now += 20000;
    const narrow = await prepare(2, ["open"]);
    hold = true;
    const removed = await invoke(2);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await narrow();
    expect(pending[1]!.signal.aborted).toBe(true);
    pending[1]!.finish();
    expect((await run(removed)).status).toBe("cancelled");
    expect((await run(first)).result).toBeUndefined();
    expect((await run(open)).frame).toEqual(frame);
    // A later activation can reach the original 30 s deadline before the
    // expiry timer fires. It must deliver the same per-run event exactly once.
    hold = false;
    const replace = await prepare(3, ["open"]);
    now += 9999;
    expect((await run(open)).frame).toEqual(frame);
    const cursor = (await api.list(workspaceId)).seq;
    const expirations = async () =>
      (await api.changes(workspaceId, cursor)).events.filter(
        (e) => e.type === "plugin.access.changed" && e.resourceId === open && e.status === "expired",
      );
    now++;
    await replace(true);
    expect(await expirations()).toEqual([]);
    await replace();
    expect(await expirations()).toMatchObject([{ revision: 1 }]);
    expect((await run(open)).frame).toBeUndefined();
    expect(await expirations()).toHaveLength(1);
    await restart();
    expect(await run(first)).toMatchObject({ generation: 1, status: "succeeded", diagnostic: { code: "stale_frame" } });
    expect((await run(queued)).status).toBe("cancelled");
    expect((await run(removed)).status).toBe("cancelled");
  } finally {
    for (const job of pending) job.finish();
  }
}, 45000);

it.runIf(supportsDarwinRuntime())(
  "retains compatible sample controls across script revisions and clears them on restart",
  async () => {
    const { api, client, workspaceId, restart } = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Both" })).result!.draftId!;
    const toggle = async (instance: string) => {
      const frame = (await api.run(workspaceId, instance)).frame;
      const control = frame?.root.kind === "panel" && frame.root.children[0];
      if (!frame || !control || control.kind !== "toggle") throw Error("missing_toggle");
      return {
        workspaceId,
        instance,
        generation: frame.generation,
        revision: frame.revision,
        event: control.event,
        checked: control.checked,
      };
    };
    const build = async (baseRevision: number, checked: boolean) => {
      const { blobId } = await api.upload(workspaceId, draftId, `${privateView}\n// ${String(baseRevision)}`);
      const r = await client.command("plugin.draft.checkpoint", {
        workspaceId,
        draftId,
        baseRevision,
        files: [{ path: "plugin.tsx", blobId }],
        deletes: [],
      });
      expect(r.status).toBe("accepted");
      await vi.waitFor(async () => expect((await api.draft(workspaceId, draftId)).status).toBe("ready"), {
        timeout: 10000,
      });
      const { checked: current, ...event } = await toggle((await api.draft(workspaceId, draftId)).runId!);
      expect(current).toBe(checked);
      return event;
    };
    const first = await build(0, false);
    expect((await client.command("plugin.input", { ...first, value: true })).status).toBe("accepted");
    await vi.waitFor(async () => expect((await toggle(first.instance)).checked).toBe(true), { timeout: 5000 });
    const next = await build(1, true);
    expect((await client.command("plugin.input", { ...first, value: false })).status).toBe("rejected");
    expect((await toggle(next.instance)).checked).toBe(true);
    await restart();
    await build(2, false);
  },
  45000,
);

it("keeps a browser-originated draft sample after the Agent finishes until its browser logs out", async () => {
  const { host, workspaceId, browser, agent } = await fixture({ pluginScripts: reviewRuntime() });
  const { client, api, logout } = browser();
  const author = await agent("ask", client);
  const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Browser sample" })).result!
    .draftId!;
  const { blobId } = await author.plugins!.upload(workspaceId, draftId, reviewSource("Sample"));
  await author.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  const read = () => api.activity(workspaceId, author.agentId);
  await vi.waitFor(async () => expect((await read()).run?.frame?.revision).toBe(1), { timeout: 8000 });
  host.agentAccess.revokeSession(author.agentId);
  const frame = (await read()).run?.frame;
  expect(frame?.revision).toBe(1);
  const control = frame?.root.kind === "panel" && frame.root.children[0];
  if (!control || control.kind !== "toggle") throw Error("Missing sample toggle");
  expect(
    (
      await client.command("plugin.input", {
        workspaceId,
        instance: frame.instance,
        generation: frame.generation,
        revision: 1,
        event: control.event,
        value: !control.checked,
      })
    ).status,
  ).toBe("accepted");
  await vi.waitFor(async () => expect((await read()).run?.frame?.revision).toBe(2), { timeout: 5000 });
  expect(logout()).toBe(true);
  expect(host.pluginService.activeResources()).toMatchObject({ views: 0, sourceWatches: 0 });
}, 15000);

it("cancels only the departing viewer's callback and keeps the Agent's last sample interactive", async () => {
  const callbacks: Array<{ signal: AbortSignal; finish: () => void }> = [];
  const { host, workspaceId, browser, agent, api } = await fixture({
    pluginScripts: {
      runtime: "quickjs-wasm-v1",
      async execute({ action, event, signal }) {
        if (action.id === "count") return { kind: "result", value: { total: 2 } };
        if (event) await new Promise<void>((finish) => callbacks.push({ signal, finish }));
        const checked = event?.value === true;
        return {
          kind: "view",
          expected: "sample",
          flags: { includeTests: checked },
          root: {
            kind: "panel",
            key: "root",
            title: "Review",
            children: [{ kind: "toggle", key: "tests", label: "Tests", checked, event: "toggle" }],
          },
        };
      },
    },
  });
  const author = await agent("ask");
  const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Two viewers" })).result!.draftId!;
  const { blobId } = await author.plugins!.upload(workspaceId, draftId, privateView);
  await author.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  const read = async () => (await api.activity(workspaceId, author.agentId)).run;
  await vi.waitFor(async () => expect((await read())?.frame?.revision).toBe(1), { timeout: 10000 });
  const frame = (await read())!.frame!;
  const toggle = frame.root.kind === "panel" && frame.root.children[0];
  if (!toggle || toggle.kind !== "toggle") throw Error("Expected sample toggle");
  const change = {
    workspaceId,
    instance: frame.instance,
    generation: frame.generation,
    revision: frame.revision,
    event: toggle.event,
    value: true,
  };
  const first = browser();
  const second = browser();
  try {
    expect((await first.client.command("plugin.input", change)).status).toBe("accepted");
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    expect(first.logout()).toBe(true);
    expect(callbacks[0]!.signal.aborted).toBe(true);
    expect(host.pluginService.activeResources()).toMatchObject({ views: 1, jobs: 0 });
    expect(await read()).toMatchObject({ status: "succeeded", frame });
    expect((await second.client.command("plugin.input", change)).status).toBe("accepted");
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    // A late answer to the first callback cannot settle its successor on the same run.
    callbacks[0]!.finish();
    await new Promise<void>((done) => setImmediate(done));
    expect(await read()).toMatchObject({ status: "running", frame });
    expect(callbacks[1]!.signal.aborted).toBe(false);
    callbacks[1]!.finish();
    await vi.waitFor(async () => expect((await read())?.frame?.revision).toBe(2));
    expect(second.logout()).toBe(true);
    expect(await author.plugins!.run(workspaceId, frame.instance)).toMatchObject({
      status: "succeeded",
      frame: { revision: 2 },
    });
    expect(host.pluginService.activeResources()).toMatchObject({ views: 1, jobs: 0, sourceWatches: 0 });
  } finally {
    for (const callback of callbacks) callback.finish();
  }
}, 20000);

it("discards a late sample rejection without reopening storage after Host shutdown", async () => {
  let rejectSample: (() => void) | undefined;
  let sampling: AbortSignal | undefined;
  const { api, client, host, restart, workspaceId } = await fixture({
    pluginScripts: {
      runtime: "quickjs-wasm-v1",
      execute({ signal }) {
        sampling = signal;
        return new Promise((_resolve, reject) => {
          rejectSample = () => reject(Error("interrupted"));
        });
      },
    },
  });
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Interrupted preview" })).result!
    .draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, privateView);
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  await vi.waitFor(() => expect(sampling?.aborted).toBe(false), { timeout: 10000 });
  await restart();
  expect(sampling?.aborted).toBe(true);
  const read = vi.spyOn(host.repo.plugins, "record");
  try {
    rejectSample!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(read).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
  }
  expect(await api.draft(workspaceId, draftId)).toMatchObject({
    revision: 1,
    status: "interrupted",
    diagnostic: { code: "interrupted", retry: "refresh" },
    files: [{ path: "plugin.tsx", blobId }],
  });
}, 20000);

it("aborts sampling on browser logout without committing a late frame or losing the checkpoint", async () => {
  let blocked: AbortSignal | undefined;
  const { host, workspaceId, browser } = await fixture({
    pluginScripts: {
      runtime: "quickjs-wasm-v1",
      execute(request) {
        blocked = request.signal;
        return new Promise((resolve) => {
          request.signal.addEventListener("abort", () => resolve({ kind: "result", value: 1 }), { once: true });
        });
      },
    },
  });
  const { client, api, logout } = browser();
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Browser sample" })).result!
    .draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, privateView);
  expect(
    (
      await client.command("plugin.draft.checkpoint", {
        workspaceId,
        draftId,
        baseRevision: 0,
        files: [{ path: "plugin.tsx", blobId }],
        deletes: [],
      })
    ).status,
  ).toBe("accepted");
  await vi.waitFor(() => expect(blocked?.aborted).toBe(false), { timeout: 10000 });
  expect(logout()).toBe(true);
  expect(blocked?.aborted).toBe(true);
  await vi.waitFor(() =>
    expect(host.pluginService.activeResources()).toMatchObject({ building: 0, views: 0, jobs: 0 }),
  );
  const draft = host.repo.plugins.record(workspaceId, "draft", draftId)?.data as PluginDraft;
  expect(draft).toMatchObject({
    revision: 1,
    status: "failed",
    diagnostic: { code: "scope_changed", retry: "reauthorize" },
    files: [{ path: "plugin.tsx", blobId }],
  });
  expect(draft.runId).toBeUndefined();
  expect(draft.previewRevision).toBeUndefined();
}, 15000);

it.runIf(supportsDarwinRuntime())(
  "keeps an Agent's live synthetic controls after an operator retry without copying operator input or inheriting a retired session",
  async () => {
    const runtime = createDarwinScriptRuntime();
    let failure: string | undefined = "isolation_unavailable";
    const { host, client, agent, workspaceId, api } = await fixture({
      pluginScripts: {
        ...runtime,
        execute(req) {
          if (failure) throw new Error(failure);
          return runtime.execute(req);
        },
      },
    });
    const author = await agent("ask");
    const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Shared sample" })).result!
      .draftId!;
    const scope = { workspaceId, draftId };
    const load = () => api.activity(workspaceId, author.agentId);
    const save = async (baseRevision: number, source: string) => {
      const { blobId } = await author.plugins!.upload(workspaceId, draftId, source);
      expect(
        (
          await author.command("plugin.draft.checkpoint", {
            ...scope,
            baseRevision,
            files: [{ path: "plugin.tsx", blobId }],
            deletes: [],
          })
        ).status,
      ).toBe("accepted");
    };
    const settle = async (status: string) => {
      await vi.waitFor(async () => expect((await load()).draft?.status).toBe(status), { timeout: 12000 });
      return await load();
    };
    const retry = async (revision: number) => {
      expect((await client.command("plugin.draft.retry", { ...scope, revision })).status).toBe("accepted");
    };
    const controls = (run: PluginRun) => {
      const root = run.frame!.root;
      if (root.kind !== "panel") throw Error("invalid_view");
      return root.children;
    };
    const values = (run: PluginRun) => controls(run).flatMap((node) => (node.kind === "meter" ? [node.value] : []));
    await save(0, privateView);
    expect((await settle("failed")).draft?.diagnostic).toEqual({ code: "isolation_unavailable", retry: "refresh" });
    failure = "interrupted";
    await retry(1);
    expect((await settle("interrupted")).draft?.diagnostic).toEqual({ code: "interrupted", retry: "refresh" });
    failure = "runner_timeout";
    await retry(1);
    expect((await settle("failed")).draft?.diagnostic).toEqual({ code: "runner_timeout", retry: "refresh" });
    failure = undefined;
    await retry(1);
    const ready = (await settle("ready")).run!;
    expect(values(ready)).toEqual([29, 14]);
    const input = async (index: number, value: string | boolean) => {
      const item = controls(ready)[index]!;
      if (!("event" in item)) throw Error("missing_control");
      return client.command("plugin.input", {
        workspaceId,
        instance: ready.runId,
        generation: 1,
        revision: 1,
        event: item.event,
        value,
      });
    };
    expect((await input(2, "operator text")).error?.code).toBe("permission_denied");
    expect((await input(0, true)).status).toBe("accepted");
    await vi.waitFor(async () => expect(values((await load()).run!)).toEqual([36, 29, 14, 7]), { timeout: 5000 });
    await save(1, privateView.slice(0, -12));
    expect(values((await settle("failed")).run!)).toEqual([36, 29, 14, 7]);
    const repaired = privateView.replace("rows.map", "rows.slice(0,2).map");
    await save(2, repaired);
    const result = await settle("ready");
    expect(values(result.run!)).toEqual([36, 29]);
    expect(JSON.stringify(result)).not.toContain("operator text");
    expect((await input(0, false)).error?.code).toBe("stale_frame");
    failure = "runner_timeout";
    await save(3, repaired.replace("Review", "Other"));
    await settle("failed");
    host.agentAccess.revokeSession(author.agentId);
    failure = undefined;
    await retry(4);
    expect(values((await settle("ready")).run!)).toEqual([29, 14]);
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "settles a busy sample and frees its handlers when a newer checkpoint commits",
  async () => {
    const runtime = createDarwinScriptRuntime();
    let blocked: AbortSignal | undefined;
    const { host, workspaceId, api, client } = await fixture({
      pluginScripts: {
        ...runtime,
        execute(request) {
          if (!request.event) return runtime.execute(request);
          blocked = request.signal;
          return new Promise((_, reject) => {
            request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
          });
        },
      },
    });
    const resources = () => host.pluginService.activeResources();
    const idle = resources();
    expect(Object.values(idle).every((n) => n === 0)).toBe(true);
    const done = host.pluginService.subscribe(() => {});
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Two frames" })).result!
      .draftId!;
    const save = async (baseRevision: number) => {
      const { blobId } = await api.upload(
        workspaceId,
        draftId,
        privateView.replaceAll("Review", `Panel${baseRevision}`),
      );
      expect(
        (
          await client.command("plugin.draft.checkpoint", {
            workspaceId,
            draftId,
            baseRevision,
            files: [{ path: "plugin.tsx", blobId }],
            deletes: [],
          })
        ).status,
      ).toBe("accepted");
      const load = () => api.draft(workspaceId, draftId);
      await vi.waitFor(
        async () => {
          const draft = await load();
          expect(draft.previewRevision, draft.diagnostic?.code ?? draft.status).toBe(baseRevision + 1);
        },
        { timeout: 10000 },
      );
      return (await load()).runId!;
    };
    const first = await save(0);
    const frame = (await api.run(workspaceId, first)).frame!;
    const toggle = frame.root.kind === "panel" && frame.root.children[0];
    if (!toggle || toggle.kind !== "toggle") throw Error("missing_toggle");
    const input = { workspaceId, instance: first, generation: 1, revision: 1, event: toggle.event, value: true };
    expect((await client.command("plugin.input", input)).status).toBe("accepted");
    expect(blocked?.aborted).toBe(false);
    expect(resources()).toEqual({ ...idle, subscriptions: 1, views: 1, callbacks: 4, jobs: 1, expiryTimers: 1 });
    const second = await save(1);
    expect(blocked?.aborted).toBe(true);
    expect((await api.run(workspaceId, first)).status).toBe("cancelled");
    expect((await client.command("plugin.input", input)).error?.code).toBe("stale_frame");
    expect((await api.run(workspaceId, second)).frame).toBeTruthy();
    expect(resources()).toEqual({ ...idle, subscriptions: 1, views: 1, callbacks: 4, expiryTimers: 1 });
    expect((await client.command("plugin.draft.delete", { workspaceId, draftId, revision: 2 })).status).toBe(
      "accepted",
    );
    done();
    expect(resources()).toEqual(idle);
  },
  30000,
);

it.runIf(supportsDarwinRuntime())(
  "runs private TSX through drafts, opaque callbacks, approvals, the SDK and a restarted Host",
  async () => {
    const { client, api, workspaceId, restart, host } = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Review" })).result!.draftId!;
    const scope = { workspaceId, draftId };
    const save = async (baseRevision: number, source: string) => {
      const { blobId } = await api.upload(workspaceId, draftId, source);
      const saved = await client.command("plugin.draft.checkpoint", {
        ...scope,
        baseRevision,
        files: [{ path: "plugin.tsx", blobId }],
        deletes: [],
      });
      expect(saved.status).toBe("accepted");
      await vi.waitFor(
        async () => expect(["failed", "ready"]).toContain((await api.draft(workspaceId, draftId)).status),
        { timeout: 8000 },
      );
      return api.draft(workspaceId, draftId);
    };
    const first = await save(0, privateView);
    expect(first).toMatchObject({ status: "ready", previewAction: "open", scriptActions: ["open", "count"] });
    const children = async (runId: string, revision: number) => {
      const load = () => api.run(workspaceId, runId);
      await vi.waitFor(async () => expect((await load()).frame?.revision).toBe(revision), { timeout: 5000 });
      const root = (await load()).frame!.root;
      if (root.kind !== "panel") throw Error("invalid_view");
      return root.children;
    };
    const firstId = first.runId!;
    const values = async (id: string, revision: number) =>
      (await children(id, revision)).flatMap((n) => (n.kind === "meter" ? [n.value] : []));
    expect(await values(firstId, 1)).toEqual([29, 14]);
    const input = async (index: number, revision: number, value?: boolean | string) => {
      const node = (await children(firstId, revision))[index]!;
      if (!("event" in node)) throw Error("missing_control");
      expect(node.event).not.toMatch(/^slot_/);
      const request = {
        workspaceId,
        generation: 1,
        instance: firstId,
        revision,
        event: node.event,
        ...(value === undefined ? {} : { value }),
      };
      const receipt = await client.command("plugin.input", request);
      expect(receipt.status).toBe("accepted");
      expect(await client.command("plugin.input", request, receipt.commandId)).toEqual(receipt);
      expect((await client.command("plugin.input", request)).error?.code).toBe("stale_frame");
      return values(firstId, revision + 1);
    };
    expect(await input(0, 1, true)).toEqual([36, 29, 14, 7]);
    expect(await input(1, 2)).toEqual([29, 14]);
    expect(await input(2, 3, "any")).toEqual([36, 29, 14, 7]);
    expect(await input(3, 4, "main")).toEqual([29, 14]);
    expect(await input(0, 5, true)).toEqual([36, 29, 14, 7]);
    const broken = await save(1, privateView.slice(0, -18));
    expect(broken).toMatchObject({ status: "failed", previewRevision: 1, runId: firstId });
    expect(await values(firstId, 6)).toEqual([36, 29, 14, 7]);
    const next = await save(2, privateView.replace("rows.map", "rows.slice(0,2).map"));
    expect(next).toMatchObject({ status: "ready", previewRevision: 3 });
    expect(await values(next.runId!, 1)).toEqual([36, 29]);
    expect((await api.run(workspaceId, firstId)).diagnostic?.code).toBe("stale_frame");
    const preview = { ...scope, revision: 3, mode: "sample" as const, actionId: "count" };
    for (const staged of [true, false]) {
      const r = await client.command("plugin.preview.start", { ...preview, input: { staged } });
      expect(r.status).toBe("accepted");
      await vi.waitFor(
        async () => {
          const run = await api.run(workspaceId, r.result!.runId!);
          expect(run, run.diagnostic?.code).toMatchObject({
            status: "succeeded",
            sampleInput: { staged },
            result: { total: staged ? 2 : 4 },
          });
        },
        { timeout: 5000 },
      );
    }
    expect((await client.command("plugin.preview.start", { ...preview, input: { staged: "false" } })).status).toBe(
      "rejected",
    );
    const digest = next.previewDigest!;
    const proposal = await client.command("plugin.propose", {
      ...scope,
      revision: 3,
      digest,
      requestedActions: ["count"],
    });
    const approval = { workspaceId, digest, expectedGeneration: 0 };
    const prepared = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
    const activation = { ...approval, operationId: prepared.result!.operationId! };
    const build = host.repo.plugins.record(workspaceId, "build", `${draftId}.3`)?.data as {
      script: { programDigest: string };
    };
    const program = host.repo.plugins.record(workspaceId, "program", `${draftId}.${build.script.programDigest}`)!;
    host.repo.write(() => host.repo.plugins.saveRecord({ ...program, data: "changed bytes" }));
    expect((await client.command("plugin.activate", activation)).error?.code).toBe("digest_mismatch");
    expect((await api.list(workspaceId)).items.some((i) => i.installationId === draftId)).toBe(false);
    host.repo.write(() => host.repo.plugins.saveRecord(program));
    const activated = await client.command("plugin.activate", activation);
    expect(activated.status).toBe("accepted");
    expect(host.repo.plugins.records("program", workspaceId)).toHaveLength(2);
    expect((await client.command("plugin.draft.delete", { ...scope, revision: 3 })).status).toBe("accepted");
    expect(host.repo.plugins.records("program", workspaceId)).toHaveLength(1);
    await restart();
    const identity = { workspaceId, installationId: draftId, generation: 1, resourceRefs: [] };
    expect((await client.command("plugin.invoke", { ...identity, actionId: "open", input: {} })).status).toBe(
      "rejected",
    );
    const call = await client.command("plugin.invoke", { ...identity, actionId: "count", input: { staged: true } });
    expect(call.status).toBe("accepted");
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, call.result!.runId!)).toMatchObject({
          status: "succeeded",
          mode: "read",
          result: { total: 1 },
        }),
      { timeout: 8000 },
    );
  },
  45000,
);

it.runIf(supportsDarwinRuntime()).each(["model", "agent", "optional model", "optional agent"] as const)(
  "sends only approved staged lines once to the selected %s and never resumes a lost response",
  async (kind) => {
    const delegated = kind.endsWith("agent");
    const optional = kind.startsWith("optional");
    const optIn = delegated ? { delegate: "pi" as const } : {};
    const requests: unknown[] = [];
    const turns: string[] = [];
    const pi =
      delegated && process.env.RAMULUS_VERIFY_PI_REVIEW === "1"
        ? await qualifyPiReview(darwinPiReviewProcess, pluginReviewRole, AbortSignal.timeout(8500))
        : {
            version: "1.12.0",
            revision: "1".repeat(64),
            run: async ({ complete }: Parameters<PiReview["run"]>[0]) => complete(),
          };
    if (!pi) throw Error("Pi review qualification failed");
    const reviewer: PiReview = {
      ...pi,
      run: (turn) => {
        turns.push(turn.content);
        return pi.run(turn);
      },
    };
    let calls = 0;
    let mode: "ok" | "redirect" | "hold" | "cancel" | "leak" = "ok";
    let stopped = false;
    const gateway = createServer(async (req, res) => {
      calls++;
      if (req.headers.authorization !== "Bearer confine-test-account") {
        res.writeHead(401);
        res.end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/models" && req.method === "GET") {
        res.end(JSON.stringify({ data: [{ id: "test/review", type: "chat" }, { id: "unsafe/?" }] }));
        return;
      }
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      if (mode === "hold") return;
      if (mode === "cancel" || mode === "leak" || (mode === "ok" && !optional)) {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        const send = (content: string, finish_reason: "stop" | null = null) =>
          res.write(
            "data: " +
              JSON.stringify({
                choices: [{ index: 0, delta: { content }, finish_reason }],
                usage: null,
              }) +
              "\r\n\r\n",
          );
        if (mode === "cancel") {
          res.once("close", () => {
            stopped = true;
          });
          send("Unverified fragment");
          return;
        }
        send(mode === "leak" ? "confine-test-" : "Synthetic ");
        send(mode === "leak" ? "account" : "private response", "stop");
        res.write('data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8,"extra":"discarded"}}\n\n');
        res.end("data: [DONE]\n\n");
        return;
      }
      if (mode === "redirect") {
        res.writeHead(307, { Location: "/second" });
        res.end();
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Synthetic private response" } }],
          usage: { completion_tokens: 8 },
        }),
      );
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      gateway.closeAllConnections();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    });
    const address = gateway.address();
    if (!address || typeof address === "string") throw Error();
    const { api, client, workspaceId, identity, agent, host, stage, restart } = await testProject(
      createDarwinScriptRuntime(),
      delegated ? reviewer : true,
      optional,
    );
    const description = await api.describe(workspaceId, identity.installationId, identity.actionId);
    const step = delegated ? "agent.delegate" : "model.request";
    expect(description.action.optionalUses).toEqual(optional ? [step] : []);
    expect(description.availableOptional).toEqual(optional ? [step] : undefined);
    if (delegated) expect((await api.capabilities()).capabilities).toContain("agent.delegate");
    const account = host.vault.create({
      kind: "custom_gateway",
      provider: "magpie",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      label: "Test gateway",
      secrets: { apiKey: "confine-test-account" },
    });
    host.vault.create({
      kind: "custom_gateway",
      provider: "magpie",
      baseUrl: "https://example.invalid",
      label: "Not local",
      secrets: { apiKey: "other-secret" },
    });
    const acting = await agent("ask");
    expect(calls).toBe(0);
    const leases = new Map<string, string>();
    const start = async () => {
      const selection = await api.reviewSelection(workspaceId, { ...identity, path: "work.ts" });
      const result = await client.command("plugin.invoke", {
        workspaceId,
        ...identity,
        resourceRefs: [selection.handle],
      });
      const runId = result.result!.runId!;
      leases.set(runId, result.result!.viewLease!);
      await vi.waitFor(async () => expect((await api.run(workspaceId, runId)).model?.status).toBe("available"), {
        timeout: 6500,
      });
      await expect(
        api.reviewModel(workspaceId, { kind: "selection", runId, ...(delegated ? {} : { delegate: "pi" as const }) }),
      ).rejects.toBeTruthy();
      const options = await api.reviewModel(workspaceId, { kind: "selection", runId, ...optIn });
      if (options.kind !== "selection") throw Error();
      expect(options.accounts.map((a) => a.id)).toEqual([account.id]);
      expect(options.transforms).toEqual(kind === "model" ? ["redact", "broken"] : undefined);
      expect(options.reviewer?.revision).toBe(delegated ? pi.revision : undefined);
      const target = { accountId: account.id, revision: options.accounts[0]!.revision, runId };
      await expect(
        acting.plugins!.reviewModel(workspaceId, { kind: "selection", runId, ...optIn }),
      ).rejects.toBeTruthy();
      const from = options.diff.split("\n").findIndex((x) => x.startsWith("+export const privateSum")) + 1;
      expect(from).toBeGreaterThan(0);
      return {
        ...target,
        ...optIn,
        kind: "review" as const,
        from,
        to: from,
        version: options.version,
        model: "test/review",
        instruction: "Review just this line.",
      };
    };
    const review = async (input: Awaited<ReturnType<typeof start>>) => {
      const data = await api.reviewModel(workspaceId, input);
      if (data.kind !== "review") throw Error();
      if (delegated) {
        expect(data.reviewer).toEqual({
          runtime: "pi",
          version: pi.version,
          revision: pi.revision,
          role: pluginReviewRole,
        });
        expect(JSON.parse(data.content)).toEqual({
          instruction: input.instruction,
          diff: expect.stringMatching(/^\+export const privateSum/),
        });
      } else expect(data.content).toMatch(/^Review just this line\.\n\n\+export const privateSum/);
      expect(data.content).not.toContain("work.ts");
      expect(data.content).not.toContain("test.ts");
      const { handle, requestDigest } = data;
      return { command: { workspaceId, runId: input.runId, handle, requestDigest }, content: data.content };
    };
    const wait = async (runId: string, status: string) =>
      vi.waitFor(async () => expect((await api.run(workspaceId, runId)).model?.status).toBe(status), { timeout: 7000 });
    if (kind === "model") {
      const fields = await start();
      const transform = (actionId: string, required = true) =>
        api.reviewModel(workspaceId, { ...fields, transform: { actionId, required } });
      await expect(transform("review", false)).rejects.toBeTruthy();
      await expect(transform("broken")).rejects.toBeTruthy();
      expect(calls).toBe(0);
      const skipped = await transform("broken", false);
      expect(skipped).toMatchObject({
        transform: { status: "skipped" },
        content: expect.stringContaining("privateSum"),
      });
      const prepared = await transform("redact");
      if (prepared.kind !== "review") throw Error();
      expect(prepared.transform?.status).toBe("applied");
      expect(prepared.content).not.toContain("privateSum");
      expect(prepared.content).toContain("publicName");
      expect(requests).toEqual([]);
      const command = {
        workspaceId,
        runId: fields.runId,
        handle: prepared.handle,
        requestDigest: prepared.requestDigest,
      };
      expect((await client.command("plugin.model.send", command)).status).toBe("accepted");
      await wait(fields.runId, "received");
      expect(requests).toMatchObject([{ messages: [{ role: "user", content: prepared.content }] }]);
      expect(JSON.stringify(requests)).not.toContain("privateSum");
      expect(JSON.stringify(host.repo.plugins.records("effect"))).not.toContain("publicName");
      expect((await client.command("plugin.model.send", command)).status).toBe("rejected");
      mode = "cancel";
      const cancelled = await review(await start());
      const runId = cancelled.command.runId;
      const sent = await client.command("plugin.model.send", cancelled.command);
      await vi.waitFor(
        async () =>
          expect((await api.run(workspaceId, runId)).progress).toMatchObject({
            phase: "delivering",
            completed: 19,
            total: 16384,
          }),
        { timeout: 5000 },
      );
      expect(JSON.stringify(await api.run(workspaceId, runId))).not.toContain("Unverified");
      expect((await client.command("plugin.cancel", { workspaceId, runId })).status).toBe("accepted");
      await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 3000 });
      await wait(runId, "unknown");
      expect(await client.command("plugin.model.send", cancelled.command, sent.commandId)).toEqual(sent);
      expect(requests).toHaveLength(2);
      mode = "leak";
      const leaking = await review(await start());
      await client.command("plugin.model.send", leaking.command);
      await wait(leaking.command.runId, "unknown");
      expect(JSON.stringify(await api.run(workspaceId, leaking.command.runId))).not.toContain("confine-test");
      expect(requests).toHaveLength(3);
      mode = "ok";
      requests.length = 0;
      calls = 0;
    }
    const first = await start();
    expect(calls).toBe(0);
    await expect(
      api.reviewModel(workspaceId, { ...first, instruction: "password = reject-this" }),
    ).rejects.toBeTruthy();
    await expect(
      api.reviewModel(workspaceId, { ...first, instruction: "Review\npassword = reject-this" }),
    ).rejects.toBeTruthy();
    expect(calls).toBe(0);
    await expect(api.reviewModel(workspaceId, { ...first, model: "other/route" })).rejects.toBeTruthy();
    const older = await review(first);
    const invalid = await review(first);
    expect(host.pluginService.activeResources().leases).toBe(1);
    expect((await client.command("plugin.model.send", older.command)).status).toBe("rejected");
    stage("work.ts", "export const privateSum=()=>0;\n");
    await client.command("plugin.model.send", invalid.command);
    await wait(first.runId, "declined");
    expect(host.pluginService.activeResources().leases).toBe(0);
    const next = await start();
    const rotated = await review(next);
    host.vault.update(account.id, { secrets: { apiKey: "other-test-account" } });
    await client.command("plugin.model.send", rotated.command);
    await wait(next.runId, "declined");
    expect(requests).toEqual([]);
    host.vault.update(account.id, { secrets: { apiKey: "confine-test-account" } });
    const fields = await start();
    const { command, content } = await review(fields);
    await expect(acting.command("plugin.model.send", command)).rejects.toMatchObject({ code: "human_only" });
    const receipt = await client.command("plugin.model.send", command);
    expect(receipt.status).toBe("accepted");
    await wait(fields.runId, "received");
    expect((await api.run(workspaceId, fields.runId)).model).toMatchObject({
      answer: "Synthetic private response",
      usage: { outputTokens: 8, ...(optional ? {} : { inputTokens: 12 }) },
      path: "work.ts",
      version: fields.version,
      from: fields.from,
      to: fields.to,
    });
    expect((await client.command("plugin.model.send", command)).status).toBe("rejected");
    expect(await client.command("plugin.model.send", command, receipt.commandId)).toEqual(receipt);
    expect(requests).toEqual([
      {
        model: fields.model,
        messages: [...(delegated ? [{ role: "system", content: pluginReviewRole }] : []), { role: "user", content }],
        max_completion_tokens: 1024,
        stream: true,
        stream_options: { include_usage: true },
      },
    ]);
    expect(turns).toEqual(delegated ? [content] : []);
    expect(host.repo.plugins.records("effect").find((r) => r.id === command.handle)?.data).toMatchObject({
      capability: delegated ? "agent.delegate" : "model.request",
      status: "completed",
    });
    mode = "redirect";
    const redirected = await review(await start());
    await client.command("plugin.model.send", redirected.command);
    const closed = redirected.command.runId;
    expect(
      (await client.command("plugin.view.release", { workspaceId, runId: closed, lease: leases.get(closed)! })).status,
    ).toBe("accepted");
    await wait(closed, "unknown");
    expect((await api.run(workspaceId, closed)).frame).toBeUndefined();
    expect(requests).toHaveLength(2);
    mode = "hold";
    const pending = await review(await start());
    const lost = await client.command("plugin.model.send", pending.command);
    await vi.waitFor(() => expect(requests).toHaveLength(3), { timeout: 4000 });
    for (const kind of ["run", "effect"] as const)
      expect(JSON.stringify(host.repo.plugins.records(kind))).not.toMatch(
        /privateSum|Synthetic private response|Unverified fragment|discarded|confine-test-account|Review just this|work\.ts/,
      );
    await restart();
    const previous = await api.run(workspaceId, fields.runId);
    expect(previous.model).toEqual({
      status: "completed",
      requestDigest: command.requestDigest,
      usage: { outputTokens: 8, ...(optional ? {} : { inputTokens: 12 }) },
    });
    expect(previous.diagnostic).toBeUndefined();
    const history = (await api.details(workspaceId, previous.installationId)).recent!;
    expect(history.find((r) => r.runId === pending.command.runId)?.trace?.effect).toMatch(/^[a-f0-9]{24}$/);
    expect(history.find((r) => r.runId === pending.command.runId)).toMatchObject({
      effect: "model",
      outcome: "unknown",
    });
    expect(history.find((r) => r.runId === fields.runId)).toMatchObject({ effect: "model", outcome: "confirmed" });
    expect(JSON.stringify(history)).not.toMatch(
      /privateSum|Synthetic private response|confine-test-account|Review just this|work\.ts|requestDigest/,
    );
    expect(previous.result).toBeUndefined();
    const refused = await api.run(workspaceId, next.runId);
    expect(refused.model?.status).toBe("declined");
    expect(refused.diagnostic).toBeUndefined();
    expect((await api.run(workspaceId, pending.command.runId)).model?.status).toBe("unknown");
    expect(await client.command("plugin.model.send", pending.command, lost.commandId)).toEqual(lost);
    expect(requests).toHaveLength(3);
  },
  60000,
);

const pullDraftSource = `import {defineAction,schema} from "ramulus";
export const meta={title:"Draft PR",uses:["workspace.changes.read","git.pr.draft"]};
export const draft=defineAction({
 id:"draft",uses:["workspace.changes.read","git.pr.draft"],input:schema.object({}),output:schema.object({title:schema.string(),body:schema.string()}),
 async run(ctx){const {files}=await ctx.workspace.changes();return {title:"Review changes",body:String(files.length)}}
});`;
async function pullProject(optional = false) {
  let posts = 0,
    reads = 0,
    visibility = "private",
    behavior = "ok",
    who = 7;
  let remote: Record<string, unknown> | undefined;
  const head = "feature/sample";
  let headSha = "",
    baseSha = "";
  const project = await fixture({
    pluginScripts: createDarwinScriptRuntime(),
    pluginDrafts: (vault, root) =>
      createGithubDrafts(vault, root, async (path, authorize, signal, payload) => {
        signal.throwIfAborted();
        const value = authorize();
        if (value !== "sample-token-for-fixture") throw Error("unrecognized");
        if (payload) {
          posts++;
          const body = JSON.parse(payload);
          if (!body.draft || body.head !== head || body.base !== "main" || path !== "/repos/Example/sample/pulls")
            throw Error("bad request");
          remote = {
            number: 29,
            title: body.title,
            body: body.body,
            draft: true,
            user: { id: who },
            head: { ref: head, sha: headSha, repo: { id: 23 } },
            base: { ref: "main", sha: baseSha, repo: { id: 23 } },
          };
          if (behavior === "lost") throw Error("disconnected");
          if (behavior === "blocking")
            await new Promise((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            );
          return remote;
        }
        reads++;
        if (path === "/user") return { id: who, login: "author" };
        if (path === "/repos/Example/sample") return { id: 23, full_name: "Example/sample", visibility };
        if (path.endsWith("/branches/main")) return { name: "main", commit: { sha: baseSha } };
        if (path.endsWith("/branches/feature%2Fsample")) return { name: head, commit: { sha: headSha } };
        if (path.includes("/pulls?")) return behavior !== "absent" && remote ? [remote] : [];
        throw Error("unexpected route");
      }),
  });
  const { client, workspaceId, git, host, api } = project;
  const local = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.email=plugins@example.invalid",
        "-c",
        "user.name=Sample",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: git, encoding: "utf8" },
    ).trim();
  local("commit", "-qm", "base");
  baseSha = local("rev-parse", "HEAD");
  local("update-ref", "refs/remotes/origin/main", baseSha);
  local("remote", "add", "origin", "https://github.com/Example/sample.git");
  local("switch", "-qc", head);
  writeFileSync(join(git, "work.ts"), "export const privateProjectMarker = 5;\n");
  local("add", "--", "work.ts");
  local("commit", "-qm", "sample");
  headSha = local("rev-parse", "HEAD");
  const credential = host.vault.create({
    kind: "api_key",
    provider: "github",
    label: "Test account",
    secrets: { apiKey: "sample-token-for-fixture" },
  });
  host.vault.create({
    kind: "api_key",
    provider: "github",
    baseUrl: "https://example.invalid",
    label: "Other service",
    secrets: { apiKey: "not-eligible" },
  });
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Prepare a draft" })).result!
    .draftId!;
  const source = optional
    ? pullDraftSource.replace(
        'id:"draft",uses:["workspace.changes.read","git.pr.draft"]',
        'id:"draft",uses:["workspace.changes.read"],optionalUses:["git.pr.draft"]',
      )
    : pullDraftSource;
  const { blobId } = await api.upload(workspaceId, draftId, source);
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.ts", blobId }],
    deletes: [],
  });
  await vi.waitFor(async () => expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "ready" }), {
    timeout: 8000,
  });
  const draft = await api.draft(workspaceId, draftId);
  expect((await api.run(workspaceId, draft.runId!)).pull).toBeUndefined();
  await expect(api.pullTarget(workspaceId, draft.runId!)).rejects.toBeTruthy();
  const trial = await client.command("plugin.preview.start", { workspaceId, draftId, revision: 1, mode: "read" });
  expect(trial.status).toBe("accepted");
  await vi.waitFor(
    async () =>
      expect(await api.run(workspaceId, trial.result!.runId!)).toMatchObject({ mode: "read", status: "succeeded" }),
    { timeout: 8000 },
  );
  await expect(api.pullTarget(workspaceId, trial.result!.runId!)).rejects.toBeTruthy();
  expect(reads).toBe(0);
  const digest = draft.previewDigest!;
  const proposal = await client.command("plugin.propose", {
    workspaceId,
    draftId,
    revision: 1,
    digest,
    requestedActions: ["draft"],
  });
  const activation = { workspaceId, digest, expectedGeneration: 0 };
  const operation = await client.command("plugin.prepare", { ...activation, proposalId: proposal.result!.proposalId! });
  expect(
    (await client.command("plugin.activate", { ...activation, operationId: operation.result!.operationId! })).status,
  ).toBe("accepted");
  const invoke = {
    workspaceId,
    installationId: draftId,
    generation: 1,
    actionId: "draft",
    input: {},
    resourceRefs: [],
  };
  const input = async () => {
    const id = (await client.command("plugin.invoke", invoke)).result!.runId!;
    await vi.waitFor(async () => expect((await api.run(workspaceId, id)).pull?.status).toBe("available"), {
      timeout: 5000,
    });
    const { accounts, ...branch } = await api.pullTarget(workspaceId, id);
    expect(accounts.map((a) => a.label)).toEqual(["Test account"]);
    return {
      runId: id,
      ...branch,
      accountId: accounts[0]!.id,
      revision: accounts[0]!.revision,
      base: "main",
      title: "Reviewed title",
      body: "Verified by reviewer",
    };
  };
  const review = async (fields: Awaited<ReturnType<typeof input>>) => {
    const doc = await api.reviewPull(workspaceId, fields);
    if (doc.status !== "review") throw Error(doc.status);
    expect(doc.diff).toContain("+export const privateProjectMarker");
    expect(doc.commits).toEqual([headSha]);
    expect(doc.body).toContain("<!-- ramulus-draft:");
    return { workspaceId, runId: fields.runId, handle: doc.handle, requestDigest: doc.requestDigest };
  };
  const finish = async (runId: string, status: string) =>
    vi.waitFor(async () => expect((await api.run(workspaceId, runId)).pull?.status).toBe(status), { timeout: 6500 });
  const config = (patch: { visibility?: string; behavior?: string; user?: number }) => {
    visibility = patch.visibility ?? visibility;
    behavior = patch.behavior ?? behavior;
    who = patch.user ?? who;
  };
  return { ...project, local, credential, invoke, input, review, finish, config, counts: () => ({ posts, reads }) };
}

it.runIf(supportsDarwinRuntime()).each([false, true])(
  "binds a draft PR to the reviewed destination, exact branch, visibility, account and one final confirmation (optional %s)",
  async (optional) => {
    const { client, host, workspaceId, credential, api, agent, local, invoke, input, review, finish, config, counts } =
      await pullProject(optional);
    const description = await api.describe(workspaceId, invoke.installationId, invoke.actionId);
    expect(description.availableOptional).toEqual(optional ? ["git.pr.draft"] : undefined);
    const fields = await input();
    expect(counts()).toEqual({ posts: 0, reads: 0 });
    const acting = await agent("ask");
    expect((await acting.command("plugin.invoke", invoke)).status).toBe("rejected");
    await expect(acting.plugins!.pullTarget(workspaceId, fields.runId)).rejects.toBeTruthy();
    await expect(api.reviewPull(workspaceId, { ...fields, repo: "Example/other" })).rejects.toBeTruthy();
    await expect(api.reviewPull(workspaceId, { ...fields, body: "password = example-password" })).rejects.toBeTruthy();
    expect(counts()).toEqual({ posts: 0, reads: 0 });
    expect(() => api.reviewPull(workspaceId, { ...fields, base: "--help" })).toThrow();
    expect(counts().reads).toBe(0);
    const changed = await review(fields);
    await expect(acting.command("plugin.pull.create", changed)).rejects.toMatchObject({ code: "human_only" });
    config({ visibility: "public" });
    await client.command("plugin.pull.create", changed);
    await finish(fields.runId, "declined");
    const moved = await review(fields);
    local("update-ref", "refs/remotes/origin/main", "HEAD");
    await client.command("plugin.pull.create", moved);
    await finish(fields.runId, "declined");
    local("update-ref", "refs/remotes/origin/main", "HEAD~");
    const rotated = await review(fields);
    host.vault.update(credential.id, { secrets: { apiKey: "rotated-test-vault" } });
    await client.command("plugin.pull.create", rotated);
    await finish(fields.runId, "declined");
    expect(counts().posts).toBe(0);
    host.vault.update(credential.id, { secrets: { apiKey: "sample-token-for-fixture" } });
    const fresh = await input();
    const old = await review(fresh);
    const approved = await review({ ...fresh, title: "Final title" });
    expect(host.pluginService.activeResources().leases).toBe(1);
    expect((await client.command("plugin.pull.create", old)).status).toBe("rejected");
    const other = {
      workspace: "other-copy",
      owner: "*",
      id: digestOf(JSON.stringify(["github-draft-v1", fresh.repo.toLowerCase(), fresh.head, fresh.base])),
      kind: "effect" as const,
    };
    host.repo.write(() => host.repo.plugins.saveRecord({ ...other, data: { status: "unknown" } }));
    expect((await client.command("plugin.pull.create", approved)).status).toBe("rejected");
    expect(counts().posts).toBe(0);
    host.repo.write(() => host.repo.plugins.eraseRecord(other.workspace, other.kind, other.id));
    const receipt = await client.command("plugin.pull.create", approved);
    expect(receipt.status).toBe("accepted");
    expect((await client.command("plugin.pull.create", approved)).status).toBe("rejected");
    await finish(fresh.runId, "created");
    expect(await client.command("plugin.pull.create", approved, receipt.commandId)).toEqual(receipt);
    expect(counts().posts).toBe(1);
    expect(JSON.stringify(host.repo.plugins.records("effect"))).not.toMatch(
      /Verified by reviewer|privateProjectMarker|Final title|sample-token|Example\/sample/,
    );
  },
  45000,
);
it.runIf(supportsDarwinRuntime())(
  "reconciles a draft PR after a lost response and restart without ever resending the POST",
  async () => {
    const { client, api, workspaceId, input, review, config, counts, finish, restart } = await pullProject();
    const fields = await input();
    const approved = await review(fields);
    config({ behavior: "lost" });
    const receipt = await client.command("plugin.pull.create", approved);
    await finish(fields.runId, "unknown");
    await restart();
    expect(await client.command("plugin.pull.create", approved, receipt.commandId)).toEqual(receipt);
    const next = await input();
    config({ behavior: "absent" });
    expect((await api.reviewPull(workspaceId, next)).status).toBe("unknown");
    config({ behavior: "ok" });
    expect(await api.reviewPull(workspaceId, next)).toEqual({
      status: "existing",
      url: "https://github.com/Example/sample/pull/29",
    });
    expect((await client.command("plugin.pull.create", approved)).status).toBe("rejected");
    expect(counts().posts).toBe(1);
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "a draft PR interrupted after dispatch remains unknown until a matching lookup",
  async () => {
    const { client, api, workspaceId, input, review, config, counts, restart } = await pullProject();
    const fields = await input();
    const lookup = { ...fields, lookupOnly: true, title: "", body: "" };
    expect(await api.reviewPull(workspaceId, lookup)).toEqual({ status: "absent" });
    expect(counts()).toEqual({ posts: 0, reads: 0 });
    const approved = await review(fields);
    config({ behavior: "blocking" });
    const receipt = await client.command("plugin.pull.create", approved);
    await vi.waitFor(() => expect(counts().posts).toBe(1), { timeout: 7000 });
    await restart();
    expect(await api.run(workspaceId, fields.runId)).toMatchObject({
      status: "outcome_unknown",
      pull: { status: "unknown" },
    });
    const fresh = await input();
    config({ user: 8 });
    await expect(api.reviewPull(workspaceId, { ...lookup, runId: fresh.runId })).rejects.toBeTruthy();
    config({ user: 7 });
    expect((await api.reviewPull(workspaceId, { ...lookup, runId: fresh.runId })).status).toBe("existing");
    expect(await client.command("plugin.pull.create", approved, receipt.commandId)).toEqual(receipt);
    expect(counts().posts).toBe(1);
    expect(await api.run(workspaceId, fields.runId)).toMatchObject({
      status: "succeeded",
      pull: { status: "confirmed", number: 29 },
    });
  },
  45000,
);

const stagedCheckSource = `import {defineAction,schema} from "ramulus";
export const meta={title:"Staged checks",uses:["workspace.files.read","task.run"]};
export const review=defineAction({
  id:"review",uses:["workspace.files.read","task.run"],input:schema.object({}),output:schema.integer(),
  async run(ctx){return (await ctx.workspace.file()).text.length;}
});`;

it.runIf(supportsDarwinRuntime())(
  "keeps a TSX view scoped to change metadata when its named sibling can request a staged test",
  async () => {
    const runtime = createDarwinScriptRuntime();
    const { client, api, workspaceId, restart } = await fixture({ pluginScripts: runtime });
    expect((await api.capabilities()).features).toEqual(expect.arrayContaining(["view-uses", "tsx-children"]));
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Review" })).result!.draftId!;
    const source = `import { Panel, Meter, defineAction, schema, type Meta, type Context } from "ramulus";
      import { size } from "./src/count.js";
      const uses = ["workspace.changes.read","workspace.files.read","task.run"] as const;
      const viewUses = ["workspace.changes.read"] as const;
      export const meta={title:"Review", uses, viewUses} satisfies Meta;
      const render = async (ctx: Context) => {
        const {files} = await ctx.workspace.changes();
        const denied=await ctx.workspace.file().then(()=>false,()=>true);
        if(!denied)throw Error();
        return <Panel title="Review"><Meter label="Count" value={size(files)} /></Panel>;
      };
      export default render;
      const input=schema.object({});
      const output=schema.integer({min:-1});
      export const check=defineAction({
        id:"check",uses:["workspace.files.read"],optionalUses:["task.run"],input,output,
        async run(ctx) {
          const denied=await ctx.workspace.changes().then(()=>false,()=>true);
          if(!denied)throw Error();
          return (await ctx.workspace.file()).text.length;
        }
      });`;
    const files = [];
    for (const [path, text] of Object.entries({
      "plugin.tsx": source,
      "src/count.ts": "export function size<T>(items:readonly T[]){return items.length}",
    })) {
      files.push({ path, ...(await api.upload(workspaceId, draftId, text)) });
    }
    const saved = await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files,
      deletes: [],
    });
    expect(saved.status).toBe("accepted");
    await vi.waitFor(async () => expect((await api.draft(workspaceId, draftId)).status).toMatch(/ready|failed/), {
      timeout: 20000,
    });
    const draft = await api.draft(workspaceId, draftId);
    expect(draft, draft.diagnostic?.code).toMatchObject({
      status: "ready",
      previewAction: "open",
      previewSource: "workspace.changes.read",
      actionPermissions: [
        { id: "open", uses: ["workspace.changes.read"] },
        { id: "check", uses: ["workspace.files.read", "task.run"] },
      ],
    });
    expect((await api.run(workspaceId, draft.runId!)).frame?.root).toMatchObject({ children: [{ value: 4 }] });
    const digest = draft.previewDigest!;
    const request = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      revision: 1,
      requestedActions: ["open"],
    });
    const proposalId = request.result!.proposalId!;
    expect(await api.proposal(workspaceId, proposalId)).toMatchObject({
      capabilities: ["workspace.changes.read"],
      source: "workspace.changes.read",
    });
    const activation = { workspaceId, digest, expectedGeneration: 0 };
    const prep = await client.command("plugin.prepare", { ...activation, proposalId });
    expect(
      (await client.command("plugin.activate", { ...activation, operationId: prep.result!.operationId! })).status,
    ).toBe("accepted");
    await restart();
    const detail = await api.describe(workspaceId, draftId, "open");
    expect(detail.action).toMatchObject({ uses: ["workspace.changes.read"], optionalUses: [], effects: ["read"] });
    expect(detail.installation.actions).toEqual(["open"]);
    expect(detail.installation.selectionActions).toBeUndefined();
    await expect(api.describe(workspaceId, draftId, "check")).rejects.toMatchObject({ code: "not_found" });
    const action = { workspaceId, installationId: draftId, generation: 1, input: {}, resourceRefs: [] };
    const opened = await client.command("plugin.invoke", { ...action, actionId: "open" });
    await vi.waitFor(
      async () =>
        expect((await api.run(workspaceId, opened.result!.runId!)).frame?.root).toMatchObject({
          children: [{ value: 1 }],
        }),
      { timeout: 10000 },
    );
    expect((await client.command("plugin.invoke", { ...action, actionId: "check" })).status).toBe("rejected");
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "keeps independent installed actions available when a sibling loses its test runner",
  async () => {
    const runtime = createDarwinScriptRuntime();
    const { runTest, ...partial } = runtime;
    const { client, api, workspaceId } = await fixture({ pluginScripts: partial });
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Local actions" })).result!
      .draftId!;
    const source =
      stagedCheckSource +
      `
export const math=defineAction({
  id:"math",uses:[],input:schema.object({}),output:schema.integer(),run(){return 42;}
});
export const length=defineAction({
  id:"length",uses:["workspace.files.read"],optionalUses:["task.run"],input:schema.object({}),output:schema.integer(),
  async run(ctx){return (await ctx.workspace.file()).text.length;}
});`;
    const { blobId } = await api.upload(workspaceId, draftId, source);
    await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.ts", blobId }],
      deletes: [],
    });
    const current = () => api.draft(workspaceId, draftId);
    await vi.waitFor(async () => expect((await current()).status).toBe("ready"), { timeout: 10000 });
    const digest = (await current()).previewDigest!;
    const actions = ["review", "math", "length"];
    const request = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      revision: 1,
      requestedActions: actions,
    });
    const activation = { workspaceId, digest, expectedGeneration: 0 };
    const prep = await client.command("plugin.prepare", { ...activation, proposalId: request.result!.proposalId! });
    expect(
      (await client.command("plugin.activate", { ...activation, operationId: prep.result!.operationId! })).status,
    ).toBe("accepted");
    const catalog = async () => (await api.list(workspaceId)).items.find((i) => i.installationId === draftId);
    const expected = { actions, unavailableActions: ["review"] };
    expect(await catalog()).toMatchObject(expected);
    expect((await catalog())?.unavailable).toBeUndefined();
    expect((await api.describe(workspaceId, draftId, "math")).installation).toMatchObject(expected);
    expect((await api.details(workspaceId, draftId)).installation).toMatchObject(expected);
    const review = { installationId: draftId, actionId: "review", generation: 1, input: {} };
    await expect(api.reviewSelection(workspaceId, { ...review, path: "work.ts" })).rejects.toMatchObject({
      code: "isolation_unavailable",
    });
    expect((await client.command("plugin.invoke", { workspaceId, ...review, resourceRefs: [] })).error?.code).toBe(
      "isolation_unavailable",
    );
    const result = await client.command("plugin.invoke", {
      workspaceId,
      ...review,
      actionId: "math",
      resourceRefs: [],
    });
    await vi.waitFor(async () => expect((await api.run(workspaceId, result.result!.runId!)).result).toBe(42), {
      timeout: 5000,
    });
    const optional = { ...review, actionId: "length" };
    const prepare = async (withTest = false) => {
      const selection = await api.reviewSelection(workspaceId, {
        ...optional,
        path: "work.ts",
        ...(withTest ? { testTarget: { test: "work.test.ts", helpers: [] } } : {}),
      });
      const started = await client.command("plugin.invoke", {
        workspaceId,
        ...optional,
        resourceRefs: [selection.handle],
      });
      const runId = started.result!.runId!;
      await vi.waitFor(async () => expect((await api.run(workspaceId, runId)).result).toBe(8), { timeout: 5000 });
      return api.run(workspaceId, runId);
    };
    expect((await api.capabilities()).features).toContain("optional-steps");
    expect((await current()).actionPermissions).toContainEqual({
      id: "length",
      uses: ["workspace.files.read", "task.run"],
    });
    const describe = () => api.describe(workspaceId, draftId, "length");
    expect(await describe()).toMatchObject({
      action: { uses: ["workspace.files.read"], optionalUses: ["task.run"], effects: ["read", "native"] },
      availableOptional: [],
    });
    const local = await prepare();
    expect(local.task).toBeUndefined();
    await expect(api.reviewTest(workspaceId, local.runId)).rejects.toBeTruthy();

    Object.assign(partial, { runTest });
    expect((await describe()).availableOptional).toEqual(["task.run"]);
    await expect(api.reviewTest(workspaceId, local.runId)).rejects.toBeTruthy();
    expect((await prepare()).task).toBeUndefined();
    expect((await prepare(true)).task?.status).toBe("available");
    expect((await catalog())?.unavailableActions).toBeUndefined();
    expect(await catalog()).toMatchObject({ actions, generation: 1, digest });
  },
  30000,
);

async function testProject(
  runtime = createDarwinScriptRuntime(),
  withModel: boolean | PiReview = false,
  optional = false,
) {
  const project = await fixture({
    pluginScripts: runtime,
    ...(withModel
      ? { pluginModels: (vault) => createMagpieReviews(vault, typeof withModel === "object" ? withModel : undefined) }
      : {}),
  });
  const { client, api, workspaceId, git } = project;
  const stage = (path: string, source: string) => {
    writeFileSync(join(git, path), source);
    execFileSync("git", ["add", "--", path], { cwd: git });
  };
  stage("work.ts", "export const privateSum = (a:number,b:number)=>a+b;\n");
  const spec = 'import {privateSum} from "./work";export async function test(){return privateSum(1,2)===3;}';
  stage("work.test.ts", spec);
  writeFileSync(join(git, "work.ts"), "this is not valid syntax");
  const { draftId } = (await client.command("plugin.draft.create", { workspaceId, title: "Staged checks" })).result!;
  const template = optional
    ? stagedCheckSource.replace(
        'id:"review",uses:["workspace.files.read","task.run"]',
        'id:"review",uses:["workspace.files.read"],optionalUses:["task.run"]',
      )
    : stagedCheckSource;
  const source = withModel
    ? template
        .replaceAll("workspace.files.read", "workspace.diff.read")
        .replaceAll("task.run", typeof withModel === "object" ? "agent.delegate" : "model.request")
        .replace("workspace.file()).text", "workspace.diff()).diff") +
      (withModel === true && !optional
        ? `
export const redact=defineAction({id:"redact",uses:[],input:schema.string(),output:schema.string(),
 run(_,s){return s.replaceAll("privateSum","publicName")}});
export const broken=defineAction({id:"broken",uses:[],input:schema.string(),output:schema.string(),
 run(_,s){if(s.includes("privateSum")) throw Error("no result");return s}});`
        : "")
    : stagedCheckSource;
  const { blobId } = await api.upload(workspaceId, draftId!, source);
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId: draftId!,
    baseRevision: 0,
    files: [{ path: "plugin.ts", blobId }],
    deletes: [],
  });
  await vi.waitFor(async () => expect(await api.draft(workspaceId, draftId!)).toMatchObject({ status: "ready" }), {
    timeout: 8000,
  });
  const draft = await api.draft(workspaceId, draftId!);
  expect((await api.run(workspaceId, draft.runId!)).task).toBeUndefined();
  await expect(api.reviewTest(workspaceId, draft.runId!)).rejects.toBeTruthy();
  const digest = draft.previewDigest!;
  const proposal = await client.command("plugin.propose", {
    workspaceId,
    draftId: draftId!,
    revision: 1,
    digest,
    requestedActions: withModel === true && !optional ? ["review", "redact", "broken"] : ["review"],
  });
  const activation = { workspaceId, digest, expectedGeneration: 0 };
  const operation = await client.command("plugin.prepare", { ...activation, proposalId: proposal.result!.proposalId! });
  expect(
    (await client.command("plugin.activate", { ...activation, operationId: operation.result!.operationId! })).status,
  ).toBe("accepted");
  const identity = { installationId: draftId!, generation: 1, actionId: "review", input: {} };
  const prepare = async () => {
    const selection = await api.reviewSelection(workspaceId, { ...identity, path: "work.ts" });
    const start = await client.command("plugin.invoke", { workspaceId, ...identity, resourceRefs: [selection.handle] });
    const runId = start.result!.runId!;
    await vi.waitFor(async () => expect((await api.run(workspaceId, runId)).task?.status).toBe("available"), {
      timeout: 6000,
    });
    const { test, subject, handle, requestDigest } = await api.reviewTest(workspaceId, runId);
    expect(test.path).toBe("work.test.ts");
    expect(subject.text).toContain("privateSum");
    expect(subject.version).toEqual(selection.version);
    return { workspaceId, runId, handle, requestDigest };
  };
  return { ...project, stage, spec, prepare, identity };
}

it.runIf(supportsDarwinRuntime())(
  "tests a staged JS and TS module graph and binds the review and result to each helper",
  async () => {
    const { api, workspaceId, client, stage, host, identity, git } = await testProject();
    expect((await api.capabilities()).features).toContain("staged-modules");
    const subject = 'import { initial } from "./seed";export const total=initial+1;';
    stage("add.js", subject);
    stage(
      "add.spec.ts",
      'import { total } from "./add.js";import { expected } from "./value.js";export function test(){return total===expected;}',
    );
    stage("seed.ts", "export const initial:number=4;");
    stage("value.js", "export const expected=5;");
    writeFileSync(join(git, "seed.ts"), "INVALID project checkout!");
    const target = { test: "add.spec.ts", helpers: ["seed.ts", "value.js"] };
    const selected = { ...identity, path: "add.js" };
    for (const testTarget of [
      { test: "other.spec.ts", helpers: [] },
      { ...target, helpers: ["other/seed.ts"] },
    ]) {
      await expect(api.reviewSelection(workspaceId, { ...selected, testTarget })).rejects.toMatchObject({
        code: "permission_denied",
      });
    }
    const prepare = async (testTarget = target) => {
      const file = await api.reviewSelection(workspaceId, { ...selected, testTarget });
      expect(file.text).toBe(subject);
      expect(file).not.toHaveProperty("helpers");
      const invoke = await client.command("plugin.invoke", { workspaceId, ...identity, resourceRefs: [file.handle] });
      const runId = invoke.result!.runId!;
      await vi.waitFor(async () => expect((await api.run(workspaceId, runId)).task?.status).toBe("available"), {
        timeout: 6000,
      });
      return { runId, ...(await api.reviewTest(workspaceId, runId)) };
    };
    const run = (r: Awaited<ReturnType<typeof prepare>>) =>
      client.command("plugin.task.start", {
        workspaceId,
        runId: r.runId,
        handle: r.handle,
        requestDigest: r.requestDigest,
      });
    const wait = (runId: string, status: string) =>
      vi.waitFor(async () => expect((await api.run(workspaceId, runId)).task?.status).toBe(status), { timeout: 12000 });
    const ok = await prepare();
    expect(ok.test.path).toBe("add.spec.ts");
    expect(ok.helpers?.map((f) => f.path)).toEqual(target.helpers);
    expect(ok.helpers?.[0]?.text).toContain("initial:number=4");
    expect((await run(ok)).status).toBe("accepted");
    await wait(ok.runId, "passed");
    const stale = await prepare();
    stage("value.js", "export const expected=6;");
    await wait(ok.runId, "stale");
    await run(stale);
    await wait(stale.runId, "stale");
    const failed = await prepare();
    await run(failed);
    await wait(failed.runId, "failed");
    const missing = await prepare({ ...target, helpers: ["value.js"] });
    await run(missing);
    await wait(missing.runId, "unavailable");
    expect((await api.run(workspaceId, missing.runId)).task).toMatchObject({ issue: "dependencies" });
    const unused = await prepare({ ...target, helpers: [...target.helpers, "work.ts"] });
    await run(unused);
    await wait(unused.runId, "unavailable");
    stage("seed.ts", "export const initial:number = false;");
    const invalid = await prepare();
    await run(invalid);
    await wait(invalid.runId, "unavailable");
    const localResult = await api.run(workspaceId, invalid.runId);
    expect(localResult).toMatchObject({
      status: "succeeded",
      result: subject.length,
      task: { status: "unavailable", issue: "compile", snapshot: invalid.snapshot },
    });
    expect(JSON.stringify(host.repo.plugins.records("run"))).not.toMatch(
      /seed\.ts|value\.js|add\.spec\.ts|initial:number/,
    );
  },
  60000,
);

it.runIf(supportsDarwinRuntime())(
  "keeps only the latest staged review when an earlier selection returns last",
  async () => {
    const { api, client, host, workspaceId, prepare } = await testProject();
    const original = await prepare();
    const { runId } = original;
    const leases = () => host.pluginService.activeResources().leases;
    expect(leases()).toBe(1);
    const originalReview = StagedTests.prototype.review;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let delayed = false;
    const held = vi.spyOn(StagedTests.prototype, "review").mockImplementationOnce(async function (
      this: StagedTests,
      ...args
    ) {
      const completed = await originalReview.apply(this, args);
      delayed = true;
      await gate;
      return completed;
    });
    try {
      const older = api.reviewTest(workspaceId, runId).then(
        () => "accepted",
        () => "rejected",
      );
      await vi.waitFor(() => expect(delayed).toBe(true), { timeout: 6000 });
      const { handle, requestDigest } = await api.reviewTest(workspaceId, runId);
      release();
      expect(await older).toBe("rejected");
      expect(leases()).toBe(1);
      expect((await client.command("plugin.task.start", original)).status).toBe("rejected");
      expect((await client.command("plugin.task.start", { workspaceId, runId, handle, requestDigest })).status).toBe(
        "accepted",
      );
      await vi.waitFor(async () => expect((await api.run(workspaceId, runId)).task?.status).toBe("passed"), {
        timeout: 9000,
      });
      expect(leases()).toBe(0);
    } finally {
      release();
      held.mockRestore();
    }
  },
  30000,
);

it.runIf(supportsDarwinRuntime())(
  "runs only reviewed staged tests and invalidates results on either revision change",
  async () => {
    const { api, workspaceId, agent, client, stage, prepare, spec, host } = await testProject();
    const acting = await agent("ask");
    expect((await api.capabilities()).capabilities).toContain("task.run");
    const stale = await prepare();
    await expect(acting.plugins!.reviewTest(workspaceId, stale.runId)).rejects.toBeTruthy();
    await expect(acting.command("plugin.task.start", stale)).rejects.toMatchObject({ code: "human_only" });
    expect((await client.command("plugin.task.start", { ...stale, requestDigest: "a".repeat(64) })).status).toBe(
      "rejected",
    );
    stage("work.test.ts", spec.replace("===3", "===4"));
    await client.command("plugin.task.start", stale);
    const wait = async (id: string, status: string) =>
      vi.waitFor(async () => expect((await api.run(workspaceId, id)).task?.status).toEqual(status), { timeout: 10000 });
    await wait(stale.runId, "stale");
    expect(host.pluginService.activeResources().leases).toBe(0);
    const fail = await prepare();
    const receipt = await client.command("plugin.task.start", fail);
    expect(receipt.status).toBe("accepted");
    expect((await client.command("plugin.task.start", fail)).status).toBe("rejected");
    await wait(fail.runId, "failed");
    expect((await api.run(workspaceId, fail.runId)).task).toMatchObject({ exitCode: 1 });
    expect(await client.command("plugin.task.start", fail, receipt.commandId)).toEqual(receipt);
    stage("work.test.ts", spec);
    const ok = await prepare();
    await client.command("plugin.task.start", ok);
    await wait(ok.runId, "passed");
    expect((await api.run(workspaceId, ok.runId)).task).toMatchObject({ exitCode: 0 });
    stage("work.ts", "export const privateSum=()=>9;");
    await wait(ok.runId, "stale");
    expect(JSON.stringify(host.repo.plugins.records("run"))).not.toMatch(/privateSum|work\.test\.ts|this is not valid/);
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "rechecks after execution and stops a cancelled or interrupted staged test without replay",
  async () => {
    let started = 0;
    const pending: (() => void)[] = [];
    const { client, api, workspaceId, stage, prepare, spec, restart } = await testProject({
      ...createDarwinScriptRuntime(),
      runTest: async (_pair, signal, startedRun) => {
        startedRun();
        started++;
        return new Promise<boolean>((resolve, reject) => {
          pending.push(() => resolve(true));
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    for (const step of ["drift", "cancel", "restart"]) {
      stage("work.test.ts", spec);
      const args = await prepare();
      const { runId } = args;
      const before = started;
      const receipt = await client.command("plugin.task.start", args);
      await vi.waitFor(() => expect(started).toBe(before + 1), { timeout: 5000 });
      if (step === "drift") {
        stage("work.test.ts", `${spec}\n`);
        pending[0]!();
        await vi.waitFor(async () => expect((await api.run(workspaceId, runId)).task?.status).toBe("stale"), {
          timeout: 4000,
        });
      } else if (step === "cancel") {
        await client.command("plugin.cancel", { workspaceId, runId });
        expect(await api.run(workspaceId, runId)).toMatchObject({ status: "cancelled", task: { status: "stopped" } });
      } else {
        await restart();
        expect(await api.run(workspaceId, runId)).toMatchObject({
          status: "failed",
          task: { status: "stopped" },
          diagnostic: { code: "interrupted" },
        });
        expect(await client.command("plugin.task.start", args, receipt.commandId)).toEqual(receipt);
        expect(started).toEqual(before + 1);
      }
    }
  },
  45000,
);

it("collects superseded checkpoints while protecting live approvals, previews and concurrent uploads", async () => {
  const { client, api, host, workspaceId, restart } = await fixture({ pluginScripts: reviewRuntime() });
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "History" })).result!.draftId!;
  const upload = async (i: number) => api.upload(workspaceId, draftId, reviewSource(`Keep ${i}`));
  const checkpoint = async (n: number) => {
    const { blobId } = await upload(n);
    const receipt = await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: n - 1,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    expect(receipt.status).toBe("accepted");
  };
  await checkpoint(1);
  const load = () => api.draft(workspaceId, draftId);
  await vi.waitFor(async () => expect((await load()).status).toBe("ready"), { timeout: 12000 });
  const digest = (await load()).previewDigest!;
  const proposal = await client.command("plugin.propose", {
    workspaceId,
    draftId,
    digest,
    requestedActions: ["open"],
    revision: 1,
  });
  expect(proposal.status).toBe("accepted");
  for (let n = 2; n <= 30; n++) await checkpoint(n);
  const concurrent = await upload(2);
  const orphan = await upload(80);
  await checkpoint(31);
  await checkpoint(32);
  await checkpoint(33);
  await vi.waitFor(async () => expect((await load()).status).toBe("ready"), { timeout: 12000 });
  const history = (await load()).retainedRevisions!;
  expect(history).toEqual([1, ...Array.from({ length: 30 }, (_, i) => i + 4)]);
  await expect(api.revision(workspaceId, draftId, 3)).rejects.toThrow();
  const store = host.repo.plugins;
  const blob = (id: string) => store.record(workspaceId, "source", `${draftId}.${id}`);
  expect(blob(concurrent.blobId)).toBeTruthy();
  expect(store.records("source", workspaceId)).toHaveLength(33);
  const reuploaded = await upload(1);
  host.repo.write(() => store.expireUploads(workspaceId, "local-operator", Date.now() + 700000));
  expect(blob(orphan.blobId)).toBeNull();
  expect(blob(concurrent.blobId)).toBeNull();
  expect(blob(reuploaded.blobId)).toBeTruthy();
  expect(store.records("source", workspaceId)).toHaveLength(31);
  const scope = { workspaceId, digest, expectedGeneration: 0 };
  const prep = await client.command("plugin.prepare", { ...scope, proposalId: proposal.result!.proposalId! });
  const result = await client.command("plugin.activate", { ...scope, operationId: prep.result!.operationId! });
  expect(result.status).toBe("accepted");
  await checkpoint(34);
  await vi.waitFor(async () => expect((await load()).status).toBe("ready"), { timeout: 12000 });
  await restart();
  expect((await api.revision(workspaceId, draftId, 1, "plugin.tsx")).source).toContain("Keep 1");
  expect((await api.describe(workspaceId, draftId, "open")).installation.digest).toBe(digest);
}, 30000);

it("ages settled metadata in bounded batches without dropping pending effects, active views or a draft preview", async () => {
  const { host, workspaceId: workspace } = await fixture();
  const store = host.repo.plugins;
  const owner = "local-operator";
  const day = 86_400_000;
  const start = 1_800_000_000_000;
  const record = (id: string, data: object = {}) => ({
    workspace,
    id,
    owner,
    kind: "run" as const,
    data: { runId: id, workspaceId: workspace, installationId: "installed", status: "succeeded", ...data },
  });
  const get = (id: string) => store.record(workspace, "run", id);
  host.repo.write(() => {
    for (let i = 0; i < 155; i++) store.saveRun(record(`old-${i}`), start);
    store.saveRun(record("fresh"), start + day);
    store.saveRun(record("fresh"), start - 1);
    store.saveRun(record("open"), start);
    store.saveRun(record("active", { status: "running" }), start);
    store.saveRun(record("unknown", { status: "outcome_unknown" }), start);
    store.saveRun(record("sent", { model: { status: "unknown" } }), start);
    store.saveRun(record("pull", { pull: { status: "submitting" } }), start);
    store.saveRun(record("write", { patchStatus: "applying" }), start);
    store.saveRun(record("effect"), start);
    store.saveRun(record("preview"), start);
    store.saveRecord({ kind: "effect", owner, workspace, id: "ticket", data: { runId: "effect", status: "unknown" } });
    store.saveRecord({ kind: "draft", owner, workspace, id: "installed", data: { runId: "preview" } });
  });
  const collect = (at: number) => host.repo.write(() => store.collectRuns(at, at - 30 * day, new Set(["open"])));
  expect(collect(start + 30 * day - 1)).toBe(false);
  expect(get("old-0")).toBeTruthy();
  expect(() =>
    host.repo.write(() => {
      collect(start + 30 * day);
      throw Error("rollback");
    }),
  ).toThrow("rollback");
  expect(get("old-0")).toBeTruthy();
  expect(collect(start + 30 * day)).toBe(true);
  expect(collect(start + 30 * day)).toBe(false);
  expect(get("old-0")).toBeNull();
  expect(get("old-154")).toBeNull();
  for (const id of ["fresh", "open", "active", "unknown", "sent", "pull", "write", "effect", "preview"])
    expect(get(id)).toBeTruthy();
  host.repo.write(() => {
    store.eraseRecord(workspace, "draft", "installed");
    store.saveRecord({ kind: "effect", owner, workspace, id: "ticket", data: { runId: "effect", status: "applied" } });
  });
  collect(start + 31 * day);
  for (const id of ["fresh", "preview", "effect"]) expect(get(id)).toBeNull();
  expect(store.record(workspace, "effect", "ticket")).toBeTruthy();
  expect(get("open")).toBeTruthy();
});

it("reconciles interrupted writes on restart without replaying effects or reopening finished work", async () => {
  const { api, host, workspaceId, restart } = await fixture();
  const store = host.repo.plugins;
  const owner = "local-operator";
  host.repo.write(() => {
    for (const [id, status] of [
      ["settled", "applied"],
      ["pending", "applying"],
      ["denied", "declined"],
    ] as const) {
      store.saveRecord({
        workspace: workspaceId,
        owner,
        kind: "run",
        id,
        data: {
          runId: id,
          workspaceId,
          installationId: "draft",
          actionId: "review",
          generation: 1,
          mode: "read",
          status: id === "settled" ? "cancelled" : "running",
          patchStatus: "applying",
        },
      });
      store.saveRecord({
        workspace: workspaceId,
        owner,
        kind: "effect",
        id,
        data: {
          capability: "workspace.patch.apply",
          runId: id,
          status,
        },
      });
    }
    for (let i = 0; i < 400; i++)
      store.saveRecord({
        workspace: workspaceId,
        owner,
        kind: "run",
        id: `finished-${i}`,
        data: { status: "succeeded" },
      });
  });
  expect(store.pending("run")).toHaveLength(3);
  expect(store.pending("effect")).toHaveLength(1);
  await restart();
  expect(await api.run(workspaceId, "pending")).toMatchObject({ patchStatus: "unknown", status: "outcome_unknown" });
  expect(await api.run(workspaceId, "denied")).toMatchObject({ patchStatus: "declined" });
  expect(await api.run(workspaceId, "settled")).toMatchObject({ patchStatus: "applied", status: "cancelled" });
  await restart();
  expect(await api.run(workspaceId, "pending")).toMatchObject({ patchStatus: "unknown", status: "outcome_unknown" });
});

it("keeps an interrupted service lease unknown after Host restart", async () => {
  const { api, host, workspaceId, restart } = await fixture();
  const runId = "service-restart-unknown";
  const expiresAt = Date.now() + 60_000;
  host.repo.write(() =>
    host.repo.plugins.saveRecord({
      workspace: workspaceId,
      owner: "local-operator",
      kind: "run",
      id: runId,
      data: {
        runId,
        workspaceId,
        installationId: "service-installation",
        actionId: "serve",
        generation: 1,
        mode: "read",
        status: "running",
        serviceExpiresAt: expiresAt,
        systemCall: "invoking",
      },
    }),
  );

  await restart();
  expect(await api.run(workspaceId, runId)).toMatchObject({
    status: "outcome_unknown",
    systemCall: "stopped",
    serviceExpiresAt: expiresAt,
    diagnostic: { code: "outcome_unknown", retry: "reconcile" },
  });
  await restart();
  expect(await api.run(workspaceId, runId)).toMatchObject({
    status: "outcome_unknown",
    diagnostic: { code: "outcome_unknown", retry: "reconcile" },
  });
});

const counterScript = `import {type Context, Panel, Text, Button, defineAction, schema} from "ramulus";
export const meta = {title:"Counter", uses:["state.read","state.write"], state:{visits:0,show:true}};
export default function Counter(ctx:Context){
  const total=Number(ctx.state.read("visits"));
  return <Panel title="Counter"><Text text={String(total)} /><Button label="Add" onClick={()=>ctx.state.write("visits",total+1)} /></Panel>;
}
export const bump=defineAction({
  id:"bump",uses:["state.read","state.write"],
  input:schema.object({}),output:schema.integer(),
  run(ctx){const next=Number(ctx.state.read("visits"))+1;ctx.state.write("visits",next);return next}
});`;
it.runIf(supportsDarwinRuntime())(
  "runs only the action the operator kept from a multi-action proposal",
  async () => {
    const { client, workspaceId, api, agent } = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const owner = await agent("ask");
    const draftId = (await owner.command("plugin.draft.create", { workspaceId, title: "Counter" })).result!.draftId!;
    const { blobId } = await owner.plugins!.upload(workspaceId, draftId, counterScript);
    await owner.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    const activity = () => api.activity(workspaceId, owner.agentId);
    await vi.waitFor(async () => expect((await activity()).draft?.status).toBe("ready"), { timeout: 12000 });
    const digest = (await activity()).draft!.previewDigest!;
    const scope = { workspaceId, draftId, digest, revision: 1 };
    const all = await owner.command("plugin.propose", { ...scope, requestedActions: ["open", "bump"] });
    expect(all.status).toBe("accepted");
    const review = await client.command("plugin.propose", { ...scope, requestedActions: ["bump"] });
    const proposalId = review.result!.proposalId!;
    expect((await activity()).proposal).toMatchObject({
      proposalId,
      requestedActions: ["bump"],
      actionPermissions: [{ id: "bump" }],
    });
    const decision = { workspaceId, digest, expectedGeneration: 0 };
    const prepared = await client.command("plugin.prepare", { ...decision, proposalId });
    expect(
      (await client.command("plugin.activate", { ...decision, operationId: prepared.result!.operationId! })).status,
    ).toBe("accepted");
    expect(await activity()).toMatchObject({ proposal: null, installation: { actions: ["bump"] } });
    expect(
      (await client.command("plugin.prepare", { ...decision, proposalId: all.result!.proposalId! })).error?.code,
    ).toBe("generation_conflict");
    const run = { workspaceId, installationId: draftId, generation: 1, input: {}, resourceRefs: [] };
    expect((await owner.command("plugin.invoke", { ...run, actionId: "open" })).error?.code).toBe("not_found");
    expect((await client.command("plugin.invoke", { ...run, actionId: "bump" })).status).toBe("accepted");
  },
  25000,
);

it.runIf(supportsDarwinRuntime())(
  "renames a counter with consent and preserves new fields across writes by older generations",
  async () => {
    const { client, api, workspaceId, restart } = await fixture({
      pluginScripts: createDarwinScriptRuntime(),
    });
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Counter" })).result!.draftId!;
    const scope = { workspaceId, installationId: draftId };
    const build = async (source: string, baseRevision: number) => {
      const { blobId } = await api.upload(workspaceId, draftId, source);
      expect(
        (
          await client.command("plugin.draft.checkpoint", {
            workspaceId,
            draftId,
            baseRevision,
            files: [{ path: "plugin.tsx", blobId }],
            deletes: [],
          })
        ).status,
      ).toBe("accepted");
      await vi.waitFor(
        async () =>
          expect(await api.draft(workspaceId, draftId)).toMatchObject({ revision: baseRevision + 1, status: "ready" }),
        { timeout: 9000 },
      );
      return { revision: baseRevision + 1, digest: (await api.draft(workspaceId, draftId)).previewDigest! };
    };
    const prepare = async (revision: { revision: number; digest: string }, expectedGeneration: number) => {
      const p = await client.command("plugin.propose", {
        workspaceId,
        draftId,
        ...revision,
        requestedActions: ["open", "bump"],
      });
      const proposalId = p.result!.proposalId!;
      const metadata = await api.proposal(workspaceId, proposalId);
      const activate = { workspaceId, digest: revision.digest, expectedGeneration };
      const params = { ...activate, proposalId };
      if (expectedGeneration > 0) {
        expect(metadata.stateKeys).toEqual({ total: "visits" });
        expect((await client.command("plugin.prepare", params)).error?.code).toBe("consent_expired");
      }
      const op = await client.command("plugin.prepare", {
        ...params,
        ...(metadata.stateKeys ? { acceptStateKeys: true as const } : {}),
        ...(metadata.stateChange ? { stateReview: metadata.stateChange.review } : {}),
      });
      expect(op.status).toBe("accepted");
      return () => client.command("plugin.activate", { ...activate, operationId: op.result!.operationId! });
    };
    const bump = async (generation: number, n: number) => {
      const call = await client.command("plugin.invoke", {
        ...scope,
        generation,
        actionId: "bump",
        input: {},
        resourceRefs: [],
      });
      expect(call.status).toBe("accepted");
      await vi.waitFor(
        async () =>
          expect(await api.run(workspaceId, call.result!.runId!)).toMatchObject({ status: "succeeded", result: n }),
        { timeout: 6000 },
      );
    };
    const original = await build(counterScript, 0);
    expect((await (await prepare(original, 0))()).status).toBe("accepted");
    await bump(1, 1);
    const renamed = await build(
      counterScript
        .replaceAll("visits", "total")
        .replace("state:{total:0,show:true}", 'state:{total:0,show:true,bonus:0},stateKeys:{total:"visits"}')
        .replace("return next}", 'ctx.state.write("bonus",Number(ctx.state.read("bonus"))+10);return next}'),
      1,
    );
    const stale = await prepare(renamed, 1);
    await bump(1, 2);
    expect((await stale()).error?.code).toBe("state_conflict");
    expect((await api.details(workspaceId, draftId)).privateState).toEqual({ visits: 2, show: true });
    expect((await (await prepare(renamed, 1))()).status).toBe("accepted");
    const beforeWrite = (await api.details(workspaceId, draftId)).history[0]!.stateChange!;
    expect(beforeWrite).toMatchObject({ renamed: [{ from: "total", to: "visits" }], hidden: ["bonus"], visible: [] });
    await bump(2, 3);
    const updated = await api.details(workspaceId, draftId);
    const undo = { ...scope, expectedGeneration: 2, generation: 1, digest: original.digest };
    const change = updated.history[0]!.stateChange!;
    expect(change.review).not.toBe(beforeWrite.review);
    expect((await client.command("plugin.rollback", undo)).error?.code).toBe("consent_expired");
    expect((await client.command("plugin.rollback", { ...undo, stateReview: beforeWrite.review })).error?.code).toBe(
      "state_conflict",
    );
    expect(updated.stateKeys).toEqual({ total: "visits" });
    expect(updated.privateState).toEqual({ total: 3, show: true, bonus: 10 });
    expect(
      (
        await client.command("plugin.rollback", {
          ...scope,
          expectedGeneration: 2,
          generation: 1,
          digest: original.digest,
          stateReview: change.review,
        })
      ).status,
    ).toBe("accepted");
    await restart();
    await bump(3, 4);
    const prior = await api.details(workspaceId, draftId);
    expect(prior.privateState).toEqual({ visits: 4, show: true });
    expect(prior.preservedState).toEqual({ bonus: 10 });
    expect(prior.history[0]?.stateChange).toMatchObject({
      renamed: [{ from: "visits", to: "total" }],
      hidden: [],
      visible: ["bonus"],
    });
    expect((await (await prepare(renamed, 3))()).status).toBe("accepted");
    await restart();
    await bump(4, 5);
    expect((await api.details(workspaceId, draftId)).privateState).toEqual({ total: 5, show: true, bonus: 20 });
    expect((await client.command("plugin.data.delete", { ...scope, expectedGeneration: 4 })).status).toBe("accepted");
    expect(await api.details(workspaceId, draftId)).toMatchObject({
      storedBytes: 0,
      privateState: { total: 0, show: true, bonus: 0 },
    });
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "isolates private state from samples, rejects stale writes and restores or erases values across restarts",
  async () => {
    const { client, api, workspaceId, restart, agent } = await fixture({
      pluginScripts: createDarwinScriptRuntime(),
    });
    const author = await agent("ask");
    const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Counter" })).result!.draftId!;
    const upload = async (source: string, baseRevision: number) => {
      const { blobId } = await author.plugins!.upload(workspaceId, draftId, source);
      const checkpoint = await author.command("plugin.draft.checkpoint", {
        workspaceId,
        draftId,
        baseRevision,
        files: [{ path: "plugin.tsx", blobId }],
        deletes: [],
      });
      expect(checkpoint.status).toBe("accepted");
      const revision = baseRevision + 1;
      const draft = await vi.waitFor(
        async () => {
          const current = await api.draft(workspaceId, draftId);
          expect(current.revision).toBe(revision);
          expect(
            ["queued", "checking", "building", "sampling"],
            `revision ${revision}: ${current.status}`,
          ).not.toContain(current.status);
          return current;
        },
        { timeout: 16000 },
      );
      expect(draft.status, `revision ${revision}: ${draft.diagnostic?.code}`).toBe("ready");
      expect(draft.previewRevision).toBe(revision);
      const digest = draft.previewDigest!;
      const proposed = await author.command("plugin.propose", {
        workspaceId,
        draftId,
        digest,
        requestedActions: ["open", "bump"],
        revision,
      });
      const proposalId = proposed.result!.proposalId!;
      expect(await api.proposal(workspaceId, proposalId)).toMatchObject({
        source: "state",
        capabilities: ["state.read", "state.write"],
      });
      return { digest, proposalId };
    };
    const { digest, proposalId } = await upload(counterScript, 0);
    const approval = { workspaceId, digest, expectedGeneration: 0 };
    const operation = await client.command("plugin.prepare", { ...approval, proposalId });
    expect(
      (await client.command("plugin.activate", { ...approval, operationId: operation.result!.operationId! })).status,
    ).toBe("accepted");
    expect(await api.capabilities()).toMatchObject({ sdkMinor: 2, entries: ["builtin", "script"] });
    expect((await api.list(workspaceId)).items).toHaveLength(2);
    const details = () => api.details(workspaceId, draftId);
    expect(await details()).toMatchObject({ storedBytes: 0, privateState: { visits: 0, show: true } });
    const identity = { workspaceId, installationId: draftId, generation: 1, input: {}, resourceRefs: [] };
    await expect(author.plugins!.details(workspaceId, draftId)).rejects.toThrow();
    expect((await author.command("plugin.invoke", { ...identity, actionId: "bump" })).status).toBe("rejected");
    const done = async (id: string, status: PluginRun["status"] = "succeeded") => {
      // Four increments share a serial queue. Observe the Host's 15 s
      // execution deadline and surface terminal diagnostics immediately.
      const run = await vi.waitFor(
        async () => {
          const current = await api.run(workspaceId, id);
          const phase = current.progress?.phase ?? current.status;
          expect(
            ["queued", "running"],
            `${current.actionId} (generation ${current.generation}): ${phase}`,
          ).not.toContain(current.status);
          return current;
        },
        { timeout: 16000, interval: 100 },
      );
      expect(run.status, `${run.actionId} (generation ${run.generation}): ${run.diagnostic?.code}`).toBe(status);
      return run;
    };
    const invoke = async (actionId: string, generation = 1) => {
      const response = await client.command("plugin.invoke", { ...identity, actionId, generation });
      expect(response.status).toBe("accepted");
      return done(response.result!.runId!);
    };
    const click = async (run: PluginRun) => {
      const frame = run.frame!;
      const node = frame.root.kind === "panel" ? frame.root.children[1] : undefined;
      if (node?.kind !== "button") throw Error("missing_button");
      const { instance, generation, revision } = frame;
      const r = await client.command("plugin.input", {
        workspaceId,
        instance,
        generation,
        revision,
        event: node.event,
      });
      expect(r.status).toBe("accepted");
    };
    const first = await invoke("open"),
      stale = await invoke("open");
    await click(first);
    expect((await done(first.runId)).frame?.revision).toBe(2);
    await click(stale);
    expect((await done(stale.runId, "failed")).diagnostic?.code).toBe("state_conflict");
    expect((await invoke("bump")).result).toBe(2);
    const sample = await author.command("plugin.preview.start", {
      workspaceId,
      draftId,
      revision: 1,
      mode: "sample",
      actionId: "bump",
    });
    expect((await done(sample.result!.runId!)).result).toBe(1);
    expect((await details()).privateState?.visits).toBe(2);
    const incompatible = await upload(
      counterScript
        .replace("visits:0", "visits:false")
        .replaceAll('ctx.state.write("visits",total+1)', 'ctx.state.write("visits",true)')
        .replaceAll('ctx.state.write("visits",next)', 'ctx.state.write("visits",true)'),
      1,
    );
    const incompatibleResult = await client.command("plugin.prepare", {
      workspaceId,
      ...incompatible,
      expectedGeneration: 1,
    });
    expect(incompatibleResult.error?.code).toBe("state_conflict");
    expect((await api.proposal(workspaceId, incompatible.proposalId)).stateConflict).toBe(true);
    expect((await author.plugins!.proposal(workspaceId, incompatible.proposalId)).stateConflict).toBeUndefined();
    await restart();
    expect((await details()).privateState?.visits).toBe(2);
    expect((await invoke("bump")).result).toBe(3);
    const last = await invoke("open");
    expect(
      (await client.command("plugin.data.delete", { workspaceId, installationId: draftId, expectedGeneration: 1 }))
        .status,
    ).toBe("accepted");
    expect((await api.run(workspaceId, last.runId)).frame).toBeUndefined();
    await restart();
    expect(await details()).toMatchObject({ storedBytes: 0, privateState: { visits: 0, show: true } });
    expect((await invoke("bump", 2)).result).toBe(1);
    const remove = (expectedGeneration: number) =>
      client.command("plugin.uninstall", {
        workspaceId,
        installationId: draftId,
        expectedGeneration,
        deleteData: false,
      });
    expect((await remove(2)).status).toBe("accepted");
    await restart();
    const archived = (await api.list(workspaceId)).retained![0]!;
    expect(archived).toMatchObject({ installationId: draftId, generation: 3 });
    expect(archived.storedBytes).toBeGreaterThan(0);
    const propose = async () => {
      const reply = await client.command("plugin.propose", {
        workspaceId,
        draftId,
        revision: 1,
        digest,
        requestedActions: ["open", "bump"],
      });
      expect(reply.status).toBe("accepted");
      return reply.result!.proposalId!;
    };
    const proposal3 = await propose();
    const activity = await api.activity(workspaceId, author.agentId);
    expect(activity.installation).toBeNull();
    expect(activity.proposal).toMatchObject({
      proposalId: proposal3,
      expectedGeneration: 3,
      retainedBytes: archived.storedBytes,
    });
    const params = { workspaceId, digest, expectedGeneration: 3, proposalId: proposal3 };
    expect((await client.command("plugin.prepare", params)).error?.code).toBe("consent_expired");
    const restore = await client.command("plugin.prepare", { ...params, retainedData: "restore" });
    expect(restore.status).toBe("accepted");
    await restart();
    const restoreParams = { workspaceId, digest, expectedGeneration: 3, operationId: restore.result!.operationId! };
    expect((await client.command("plugin.activate", restoreParams)).status).toBe("accepted");
    expect((await details()).agents).toEqual([]);
    expect((await invoke("bump", 4)).result).toBe(2);
    expect((await remove(4)).status).toBe("accepted");
    const discard = await client.command("plugin.prepare", {
      ...params,
      expectedGeneration: 5,
      proposalId: await propose(),
      retainedData: "discard",
    });
    expect(discard.status).toBe("accepted");
    expect((await api.list(workspaceId)).retained?.[0]?.storedBytes).toBeGreaterThan(0);
    const fresh = { workspaceId, digest, expectedGeneration: 5, operationId: discard.result!.operationId! };
    expect((await client.command("plugin.activate", fresh)).status).toBe("accepted");
    await restart();
    expect((await details()).storedBytes).toBe(0);
    expect((await invoke("bump", 6)).result).toBe(1);
    // Each invocation reads private state after the previous commit, even when
    // submitted together through the SDK. Existing stale view events still conflict.
    const increments = await Promise.all(Array.from({ length: 4 }, () => invoke("bump", 6)));
    expect(increments.map((r) => r.result).sort()).toEqual([2, 3, 4, 5]);
    expect((await details()).privateState).toMatchObject({ visits: 5 });
    expect((await remove(6)).status).toBe("accepted");
    const obsolete = await client.command("plugin.prepare", {
      ...params,
      expectedGeneration: 7,
      proposalId: await propose(),
      retainedData: "restore",
    });
    expect(obsolete.status).toBe("accepted");
    expect(
      (await client.command("plugin.data.delete", { workspaceId, installationId: draftId, expectedGeneration: 7 }))
        .status,
    ).toBe("accepted");
    expect(
      (
        await client.command("plugin.activate", {
          ...fresh,
          expectedGeneration: 7,
          operationId: obsolete.result!.operationId!,
        })
      ).error?.code,
    ).toBe("generation_conflict");
    await restart();
    expect((await api.list(workspaceId)).retained).toBeUndefined();
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "keeps private TSX flags across restart, preserves the prior frame on conflict, and retires uninstalled programs",
  async () => {
    const { client, api, workspaceId, restart, host } = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "View state" })).result!
      .draftId!;
    const { blobId } = await api.upload(workspaceId, draftId, privateView);
    const scope = { workspaceId, draftId };
    await client.command("plugin.draft.checkpoint", {
      ...scope,
      baseRevision: 0,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    await vi.waitFor(
      async () => {
        const state = await api.draft(workspaceId, draftId);
        if (state.status === "failed") throw Error(JSON.stringify(state));
        expect(state.status).toBe("ready");
      },
      { timeout: 8000 },
    );
    const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
    const proposal = await client.command("plugin.propose", {
      ...scope,
      digest,
      requestedActions: ["open"],
      revision: 1,
    });
    const approval = { workspaceId, digest, expectedGeneration: 0 };
    const operation = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
    expect(
      (await client.command("plugin.activate", { ...approval, operationId: operation.result!.operationId! })).status,
    ).toBe("accepted");
    const identity = { workspaceId, installationId: draftId };
    const open = async (expected: boolean) => {
      const call = await client.command("plugin.invoke", {
        ...identity,
        generation: 1,
        actionId: "open",
        input: {},
        resourceRefs: [],
      });
      const id = call.result!.runId!;
      await vi.waitFor(async () => expect((await api.run(workspaceId, id)).status).toBe("succeeded"), {
        timeout: 8000,
      });
      const frame = (await api.run(workspaceId, id)).frame!;
      const toggle = frame.root.kind === "panel" && frame.root.children[0];
      if (!toggle || toggle.kind !== "toggle") throw Error("missing_toggle");
      expect(toggle.checked).toBe(expected);
      return { workspaceId, generation: 1, revision: 1, instance: id, event: toggle.event, value: !expected };
    };
    const first = await open(false);
    const other = await open(false);
    expect((await client.command("plugin.input", first)).status).toBe("accepted");
    await vi.waitFor(async () => expect((await api.run(workspaceId, first.instance)).frame?.revision).toBe(2), {
      timeout: 5000,
    });
    expect((await client.command("plugin.input", other)).status).toBe("accepted");
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, other.instance)).toMatchObject({
          frame: { revision: 1 },
          diagnostic: { code: "state_conflict" },
        }),
      { timeout: 5000 },
    );
    expect((await api.details(workspaceId, draftId)).preferences).toEqual({ includeTests: true });
    expect(host.repo.plugins.records("program", workspaceId)).toHaveLength(1);
    await restart();
    const fresh = await open(true);
    expect((await client.command("plugin.draft.delete", { ...scope, revision: 1 })).status).toBe("accepted");
    expect(
      (await client.command("plugin.uninstall", { ...identity, expectedGeneration: 1, deleteData: true })).status,
    ).toBe("accepted");
    expect((await client.command("plugin.input", fresh)).error?.code).toBe("stale_frame");
  },
  35000,
);

it("declines executable drafts on a Host without the qualified executor, preserving the shipped ranking", async () => {
  const { client, api, workspaceId } = await fixture();
  expect((await api.capabilities()).entries).toEqual(["builtin"]);
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Private" })).result!.draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, privateView);
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  await vi.waitFor(
    async () =>
      expect(await api.draft(workspaceId, draftId)).toMatchObject({
        status: "failed",
        diagnostic: { code: "isolation_unavailable", retry: "none" },
      }),
    { timeout: 8000 },
  );
  expect((await api.list(workspaceId)).items).toMatchObject([{ origin: "builtin" }]);
});

const selectedFileSource = String.raw`import {defineAction,schema} from "ramulus";
export const meta={title:"Selected file",uses:["workspace.files.read","workspace.diff.read","workspace.patch.propose"]};
export const inspect=defineAction({
  id:"review",uses:["workspace.files.read","workspace.diff.read","workspace.patch.propose"],
  input:schema.object({upper:schema.boolean()}),
  output:schema.object({path:schema.string(),length:schema.integer(),added:schema.integer()}),
  async run(ctx,{upper}){
    const file=await ctx.workspace.file();
    const reviewed=await ctx.workspace.files();
    if(!reviewed.some(item=>item.path===file.path)) throw Error("missing reviewed file");
    const {diff}=await ctx.workspace.diff();
    ctx.workspace.propose(upper?file.text.toUpperCase():file.text.trimEnd()+"\n");
    return {path:file.path,length:file.text.length,added:diff.split("\n").filter(line=>line.startsWith("+")&&!line.startsWith("+++")).length};
  }
});
export const count=defineAction({
  id:"lines",uses:["workspace.diff.read"],input:schema.object({}),output:schema.integer(),
  async run(ctx){
    const {diff}=await ctx.workspace.diff();
    return diff.length;
  }
});`;

const directoryTreeSource = `import {defineAction,schema} from "ramulus";
export const meta={title:"Workspace tree",uses:["workspace.directory.read"]};
export const inspect=defineAction({
  id:"inspect",uses:["workspace.directory.read"],input:schema.object({}),
  output:schema.object({found:schema.boolean(),count:schema.integer({min:0}),digest:schema.string()}),
  async run(ctx){
    const tree=await ctx.workspace.tree();
    return {found:tree.files.includes("work.ts"),count:tree.files.length,digest:tree.digest};
  }
});`;

it.runIf(supportsDarwinRuntime())(
  "gives an explicitly declared action a bounded relative workspace tree",
  async () => {
    const { client, api, workspaceId, git } = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    writeFileSync(join(git, "work.ts"), "export const work = true;\n");
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Workspace tree" })).result!
      .draftId!;
    const { blobId } = await api.upload(workspaceId, draftId, directoryTreeSource);
    await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.ts", blobId }],
      deletes: [],
    });
    await vi.waitFor(
      async () => {
        const state = await api.draft(workspaceId, draftId);
        if (state.status === "failed") throw Error(JSON.stringify(state));
        expect(state.status).toBe("ready");
      },
      { timeout: 8000 },
    );
    const draft = await api.draft(workspaceId, draftId);
    expect(draft.selectionActions).toBeUndefined();
    const digest = draft.previewDigest!;
    const proposal = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      requestedActions: ["inspect"],
      revision: 1,
    });
    const approval = { workspaceId, digest, expectedGeneration: 0 };
    const operation = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
    expect(
      (await client.command("plugin.activate", { ...approval, operationId: operation.result!.operationId! })).status,
    ).toBe("accepted");
    const invoke = await client.command("plugin.invoke", {
      workspaceId,
      installationId: draftId,
      generation: 1,
      actionId: "inspect",
      input: {},
      resourceRefs: [],
    });
    expect(invoke.status).toBe("accepted");
    await vi.waitFor(async () => expect((await api.run(workspaceId, invoke.result!.runId!)).status).toBe("succeeded"), {
      timeout: 8000,
    });
    expect(await api.run(workspaceId, invoke.result!.runId!)).toMatchObject({
      result: { found: true, digest: expect.stringMatching(/^W\/"tree-/) },
    });
  },
  35000,
);

it.runIf(supportsDarwinRuntime())(
  "binds a reviewed staged file to one input and generation and never persists its source or proposal",
  async () => {
    const { client, api, workspaceId, host, git, agent } = await fixture({
      pluginScripts: createDarwinScriptRuntime(),
    });
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Selected file" })).result!
      .draftId!;
    const stage = (source: string) => {
      writeFileSync(join(git, "work.ts"), source);
      execFileSync("git", ["add", "--", "work.ts"], { cwd: git });
    };
    const save = async (baseRevision: number, source: string) => {
      const { blobId } = await api.upload(workspaceId, draftId, source);
      const receipt = await client.command("plugin.draft.checkpoint", {
        workspaceId,
        draftId,
        baseRevision,
        files: [{ path: "plugin.ts", blobId }],
        deletes: [],
      });
      expect(receipt.status).toBe("accepted");
      await vi.waitFor(
        async () => expect(["ready", "failed"]).toContain((await api.draft(workspaceId, draftId)).status),
        { timeout: 12000 },
      );
      return api.draft(workspaceId, draftId);
    };
    const invalid = await save(
      0,
      selectedFileSource.replace("return diff.length;", "await ctx.workspace.file();return diff.length;"),
    );
    expect(invalid).toMatchObject({ status: "failed" });
    const draft = await save(1, selectedFileSource);
    expect(draft).toMatchObject({ status: "ready", selectionActions: ["review", "lines"] });
    const sample = await api.run(workspaceId, draft.runId!);
    expect(sample.result).toMatchObject({ path: "src/summary.ts" });
    expect(sample.suggestion?.path).toBe("src/summary.ts");
    const digest = draft.previewDigest!;
    const proposed = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      revision: 2,
      digest,
      requestedActions: ["review", "lines"],
    });
    const proposalId = proposed.result!.proposalId!;
    expect(await api.proposal(workspaceId, proposalId)).toMatchObject({
      source: "selection",
      capabilities: ["workspace.diff.read", "workspace.files.read", "workspace.patch.propose"],
    });
    const approval = { workspaceId, digest, expectedGeneration: 0 };
    const operation = await client.command("plugin.prepare", { ...approval, proposalId });
    expect(
      (await client.command("plugin.activate", { ...approval, operationId: operation.result!.operationId! })).status,
    ).toBe("accepted");
    const identity = { installationId: draftId, generation: 1, actionId: "review", input: { upper: true } };
    const request = { ...identity, path: "work.ts" };
    const invoke = (ref: string, input = identity.input) =>
      client.command("plugin.invoke", { ...identity, workspaceId, input, resourceRefs: ref ? [ref] : [] });
    expect((await invoke("")).status).toBe("rejected");
    expect(
      (
        await client.command("plugin.selection", {
          workspaceId,
          installationId: draftId,
          generation: 1,
          actionId: "review",
          paths: ["work.ts"],
        })
      ).status,
    ).toBe("rejected");
    const actor = await agent("ask");
    await expect(actor.plugins!.reviewSelection(workspaceId, request)).rejects.toBeDefined();
    await expect(api.reviewSelection(workspaceId, { ...request, path: ".env" })).rejects.toBeDefined();
    stage("privateSource\nsecond line\n");
    writeFileSync(join(git, "work.ts"), "not staged\n");
    const read = () => api.reviewSelection(workspaceId, request);
    const consent = await read();
    expect(consent.text).toBe("privateSource\nsecond line\n");
    expect(consent.diff).toContain("+privateSource");
    expect(consent.diff).not.toContain("not staged");
    writeFileSync(join(git, "other.ts"), "other source\n");
    execFileSync("git", ["add", "--", "other.ts"], { cwd: git });
    await expect(
      Promise.resolve().then(() => api.reviewSelection(workspaceId, { ...request, paths: ["other.ts"] })),
    ).rejects.toBeDefined();
    const batch = await api.reviewSelection(workspaceId, { ...request, paths: ["work.ts", "other.ts"] });
    expect(batch.files.map((item) => item.path)).toEqual(["work.ts", "other.ts"]);
    expect(batch.files[1]?.text).toBe("other source\n");
    const batched = await invoke(batch.handle);
    expect(batched.status).toBe("accepted");
    await vi.waitFor(
      async () => expect((await api.run(workspaceId, batched.result!.runId!)).status).toBe("succeeded"),
      {
        timeout: 8000,
      },
    );
    expect((await api.run(workspaceId, batched.result!.runId!)).result).toMatchObject({ path: "work.ts" });
    const batchStale = await api.reviewSelection(workspaceId, { ...request, paths: ["work.ts", "other.ts"] });
    writeFileSync(join(git, "other.ts"), "other drift\n");
    execFileSync("git", ["add", "--", "other.ts"], { cwd: git });
    const staleBatch = await invoke(batchStale.handle);
    expect(staleBatch.status).toBe("accepted");
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, staleBatch.result!.runId!)).toMatchObject({
          status: "failed",
          diagnostic: { code: "scope_changed" },
        }),
      { timeout: 5000 },
    );
    writeFileSync(join(git, "other.ts"), "other source\n");
    execFileSync("git", ["add", "--", "other.ts"], { cwd: git });
    const diffOnly = await api.reviewSelection(workspaceId, { ...request, actionId: "lines", input: {} });
    expect(diffOnly.text).toBeUndefined();
    expect(diffOnly.diff).toBe(consent.diff);
    expect((await invoke(diffOnly.handle)).status).toBe("rejected");
    expect((await invoke(consent.handle, { upper: false })).status).toBe("rejected");
    const accepted = await invoke(consent.handle);
    expect(accepted.status).toBe("accepted");
    expect((await invoke(consent.handle)).status).toBe("rejected");
    const load = () => api.run(workspaceId, accepted.result!.runId!);
    await vi.waitFor(async () => expect((await load()).status).toBe("succeeded"), { timeout: 8000 });
    expect(await load()).toMatchObject({
      result: { path: "work.ts", added: 2, length: 26 },
      suggestion: {
        path: "work.ts",
        version: consent.version,
        before: consent.text,
        after: consent.text!.toUpperCase(),
      },
    });
    expect(readFileSync(join(git, "work.ts"), "utf8")).toBe("not staged\n");
    expect(JSON.stringify(host.repo.plugins.records("run"))).not.toMatch(/privateSource|PRIVATESOURCE/);
    const stale = await read();
    stage("changed\n");
    const late = await invoke(stale.handle);
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, late.result!.runId!)).toMatchObject({
          status: "failed",
          diagnostic: { code: "scope_changed" },
        }),
      { timeout: 5000 },
    );
    const revoke = await read();
    await client.command("plugin.disable", { workspaceId, installationId: draftId, expectedGeneration: 1 });
    expect((await invoke(revoke.handle)).status).toBe("rejected");
    expect((await load()).suggestion).toBeUndefined();
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "requires an exact human decision for one unstaged edit and never overwrites drift or follows a replacement link",
  async () => {
    const { client, api, workspaceId, host, git, agent, restart } = await fixture({
      pluginScripts: createDarwinScriptRuntime(),
    });
    const source = selectedFileSource.replaceAll(
      '"workspace.patch.propose"',
      '"workspace.patch.propose","workspace.patch.apply"',
    );
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Apply suggestion" })).result!
      .draftId!;
    const { blobId } = await api.upload(workspaceId, draftId, source);
    await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.ts", blobId }],
      deletes: [],
    });
    await vi.waitFor(
      async () => {
        const { status, diagnostic } = await api.draft(workspaceId, draftId);
        expect({ status, diagnostic }).toEqual({ status: "ready", diagnostic: undefined });
      },
      {
        timeout: 8000,
      },
    );
    const draft = await api.draft(workspaceId, draftId);
    expect((await api.run(workspaceId, draft.runId!)).suggestion?.approval).toBeUndefined();
    const digest = draft.previewDigest!;
    const proposal = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      requestedActions: ["review"],
      revision: 1,
    });
    const approval = { workspaceId, digest, expectedGeneration: 0 };
    const operation = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
    expect(
      (await client.command("plugin.activate", { ...approval, operationId: operation.result!.operationId! })).status,
    ).toBe("accepted");
    const identity = { installationId: draftId, generation: 1, actionId: "review", input: { upper: true } };
    const file = join(git, "work.ts");
    const original = readFileSync(file, "utf8");
    const propose = async () => {
      const { handle } = await api.reviewSelection(workspaceId, { ...identity, path: "work.ts" });
      const execution = await client.command("plugin.invoke", { workspaceId, ...identity, resourceRefs: [handle] });
      expect(execution.status).toBe("accepted");
      const runId = execution.result!.runId!;
      await vi.waitFor(async () => expect((await api.run(workspaceId, runId)).status).toBe("succeeded"), {
        timeout: 5000,
      });
      const patch = (await api.run(workspaceId, runId)).suggestion!;
      expect(patch.after).toBe(original.toUpperCase());
      const { handle: permit, requestDigest } = patch.approval!;
      return { workspaceId, runId, handle: permit, requestDigest };
    };
    const wait = async (runId: string, status: string) =>
      vi.waitFor(async () => expect((await api.run(workspaceId, runId)).patchStatus).toBe(status), { timeout: 6000 });
    const first = await propose();
    const acting = await agent("ask");
    await expect(acting.command("plugin.patch.apply", first)).rejects.toMatchObject({ code: "human_only" });
    expect((await client.command("plugin.patch.apply", { ...first, requestDigest: "a".repeat(64) })).status).toBe(
      "rejected",
    );
    expect(readFileSync(file, "utf8")).toBe(original);
    writeFileSync(file, "Keep my pending changes\n");
    const drift = await client.command("plugin.patch.apply", first);
    expect(drift.status).toBe("accepted");
    await wait(first.runId, "declined");
    expect(readFileSync(file, "utf8")).toBe("Keep my pending changes\n");
    writeFileSync(file, original);
    const second = await propose();
    const other = join(git, "other.ts");
    writeFileSync(other, original);
    unlinkSync(file);
    symlinkSync(other, file);
    await client.command("plugin.patch.apply", second);
    await wait(second.runId, "declined");
    expect(readFileSync(other, "utf8")).toBe(original);
    unlinkSync(file);
    writeFileSync(file, original);
    const third = await propose();
    const accepted = await client.command("plugin.patch.apply", third);
    expect((await client.command("plugin.patch.apply", third)).status).toBe("rejected");
    await wait(third.runId, "applied");
    expect(readFileSync(file, "utf8")).toBe(original.toUpperCase());
    expect(execFileSync("git", ["show", ":work.ts"], { cwd: git, encoding: "utf8" })).toBe(original);
    expect(await client.command("plugin.patch.apply", third, accepted.commandId)).toEqual(accepted);
    expect(JSON.stringify(host.repo.plugins.records("effect"))).not.toMatch(/work\.ts|one|two|ONE|TWO/);
    await restart();
    expect((await api.run(workspaceId, third.runId)).patchStatus).toBe("applied");
    expect(await client.command("plugin.patch.apply", third, accepted.commandId)).toEqual(accepted);
    expect((await client.command("plugin.patch.apply", third)).status).toBe("rejected");
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "keeps private text trials outside the Agent sample and requires the reviewed revision",
  async () => {
    const { api, workspaceId, client, agent, host } = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const author = await agent("ask");
    const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Dedupe" })).result!.draftId!;
    const source = `import {defineAction,schema} from "ramulus";
 export const meta={title:"Dedupe",uses:[]};
 function transform(text:string){return [...new Set(text.split("\\n"))].join("\\n")}
 export const dedupe=defineAction({id:"dedupe",uses:[],input:schema.string(),output:schema.string(),run(_ctx,text){return transform(text)}});`;
    const save = async (baseRevision: number, code: string) => {
      const { blobId } = await author.plugins!.upload(workspaceId, draftId, code);
      expect(
        (
          await author.command("plugin.draft.checkpoint", {
            workspaceId,
            draftId,
            baseRevision,
            files: [{ path: "dedupe.ts", blobId }],
            deletes: [],
          })
        ).status,
      ).toBe("accepted");
    };
    await save(0, source);
    await vi.waitFor(
      async () =>
        expect(await api.draft(workspaceId, draftId)).toMatchObject({
          status: "ready",
          textPreview: { maxBytes: 16384 },
        }),
      { timeout: 12000 },
    );
    const initial = await api.activity(workspaceId, author.agentId);
    expect(initial.run).toMatchObject({
      sampleInput: "Atlas\nMaple\nAtlas\natlas\nCedar",
      result: "Atlas\nMaple\natlas\nCedar",
    });
    const trial = {
      draftId,
      revision: 1,
      digest: initial.draft!.previewDigest!,
      actionId: "dedupe",
      input: "Private 🐣\n中文\nPrivate 🐣",
    };
    await expect(author.plugins!.textTrial(workspaceId, trial)).rejects.toThrow();
    await expect(api.textTrial(workspaceId, { ...trial, digest: "3".repeat(64) })).rejects.toThrow();
    await expect(api.textTrial(workspaceId, { ...trial, input: "🙂".repeat(4097) })).rejects.toThrow();
    expect((await api.textTrial(workspaceId, trial)).result).toBe("Private 🐣\n中文");
    expect((await api.textTrial(workspaceId, { ...trial, input: "" })).result).toBe("");
    const after = await api.activity(workspaceId, author.agentId);
    expect(after.seq).toBe(initial.seq);
    expect(after.run).toEqual(initial.run);
    expect(JSON.stringify(await author.plugins!.run(workspaceId, initial.run!.runId))).not.toContain("Private");
    await save(1, `${source}\nconst broken=;`);
    await vi.waitFor(
      async () => expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "failed", previewRevision: 1 }),
      { timeout: 12000 },
    );
    expect((await api.textTrial(workspaceId, trial)).result).toBe("Private 🐣\n中文");
    await save(2, source.replace("return transform(text)", "return transform(text.toLowerCase())"));
    await vi.waitFor(
      async () => expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "ready", previewRevision: 3 }),
      { timeout: 12000 },
    );
    await expect(api.textTrial(workspaceId, trial)).rejects.toThrow();
    const current = { ...trial, revision: 3, digest: (await api.draft(workspaceId, draftId)).previewDigest! };
    expect((await api.textTrial(workspaceId, current)).result).toBe("private 🐣\n中文");
    const ready = await api.activity(workspaceId, author.agentId);
    expect(ready.draft?.quickKeep).toBe(true);
    const keep = {
      workspaceId,
      draftId,
      actionId: "dedupe",
      revision: 3,
      digest: current.digest,
      runId: ready.run!.runId,
    };
    await expect(author.command("plugin.keep", keep)).rejects.toThrow();
    expect((await client.command("plugin.keep", { ...keep, runId: initial.run!.runId })).status).toBe("rejected");
    const kept = await client.command("plugin.keep", keep, "keep-preview-demo");
    expect(kept.result).toMatchObject({ installationId: draftId, generation: "1" });
    expect(await client.command("plugin.keep", keep, "keep-preview-demo")).toEqual(kept);
    expect((await client.command("plugin.keep", keep)).status).toBe("rejected");
    const installed = {
      installationId: draftId,
      generation: 1,
      digest: current.digest,
      safetyRevision: 0,
      actionId: "dedupe",
      input: "River\nriver\nMoss\nRiver",
    };
    expect((await api.list(workspaceId)).items.find((i) => i.installationId === draftId)?.textActions).toEqual([
      { actionId: "dedupe", maxBytes: 16384 },
    ]);
    expect((await api.textTrial(workspaceId, installed)).result).toBe("river\nmoss");
    await expect(api.textTrial(workspaceId, { ...installed, generation: 2 })).rejects.toThrow();
    await expect(api.textTrial(workspaceId, { ...installed, safetyRevision: 1 })).rejects.toThrow();
    await expect(author.plugins!.textTrial(workspaceId, installed)).rejects.toThrow();
    const peer = await agent("ask");
    const reader = await agent("read-only");
    const share = async () => (await api.describe(workspaceId, draftId, "dedupe")).toolAccess!;
    const list = async () => (await peer.plugins!.list(workspaceId)).items.find((a) => a.installationId === draftId);
    const invoke = {
      workspaceId,
      installationId: draftId,
      actionId: "dedupe",
      generation: 1,
      input: installed.input,
      resourceRefs: [],
    };
    expect(await list()).toBeUndefined();
    expect((await peer.command("plugin.invoke", invoke)).status).toBe("rejected");
    const access = await share();
    expect(access.eligible).toContain(peer.agentId);
    expect(access.eligible).not.toContain(reader.agentId);
    const grant = {
      workspaceId,
      installationId: draftId,
      actionId: "dedupe",
      expectedGeneration: 1,
      digest: current.digest,
      agentId: peer.agentId,
      enabled: true,
      binding: access.binding,
    };
    await expect(peer.command("plugin.tool.access", grant)).rejects.toThrow();
    expect((await client.command("plugin.tool.access", { ...grant, agentId: reader.agentId })).status).toBe("rejected");
    expect((await client.command("plugin.tool.access", grant)).status).toBe("accepted");
    expect(await list()).toMatchObject({ actions: ["dedupe"] });
    expect((await peer.plugins!.tools(workspaceId)).find((tool) => tool.installationId === draftId)).toMatchObject({
      id: pluginAgentToolId(draftId, "dedupe", 1, current.digest),
      actionId: "dedupe",
      generation: 1,
    });
    expect((await peer.plugins!.describe(workspaceId, draftId, "dedupe")).toolAccess).toBeUndefined();
    await expect(peer.plugins!.revision(workspaceId, draftId, 3)).rejects.toThrow();
    const shared = await peer.command("plugin.invoke", invoke);
    expect(shared.status).toBe("accepted");
    const tools = host.pluginService.agentTools(`agent:${peer.agentId}`, workspaceId);
    expect(tools.map((tool) => tool.id)).toContain(pluginAgentToolId(draftId, "dedupe", 1, current.digest));
    expect(tools.find((tool) => tool.id === pluginAgentToolId(draftId, "dedupe", 1, current.digest))).toEqual(
      expect.objectContaining({
        installationId: draftId,
        actionId: "dedupe",
        generation: 1,
        digest: current.digest,
        command: { type: "plugin.invoke", installationId: draftId, actionId: "dedupe", generation: 1 },
      }),
    );
    await client.command("library.settings.update", {
      settings: {
        ...host.repo.librarySettings(),
        mcpRouter: { ...host.repo.librarySettings().mcpRouter, enabled: true, allTools: true },
      },
    });
    const pluginListResponse = await host.mcpRouter.handleHttpRequest(
      new Request("http://127.0.0.1/mcp/router/claude/plugin-workspace", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      { executor: "claude", workspaceId, agentId: peer.agentId, pluginOnly: true },
    );
    const pluginList = (await pluginListResponse.json()) as {
      result: { tools: Array<{ name: string; description?: string }> };
    };
    const pluginToolName = pluginList.result.tools.find((item) =>
      item.description?.toLowerCase().includes("dedupe"),
    )?.name;
    expect(pluginToolName).toMatch(/^ramulus_plugin__/);
    const pluginCallResponse = await host.mcpRouter.handleHttpRequest(
      new Request("http://127.0.0.1/mcp/router/claude/plugin-workspace", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: pluginToolName,
            arguments: { input: installed.input },
          },
        }),
      }),
      { executor: "claude", workspaceId, agentId: peer.agentId, pluginOnly: true },
    );
    const pluginCall = (await pluginCallResponse.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(pluginCall.result.isError).toBe(false);
    expect(pluginCall.result.content[0]?.text).toContain("river");
    const runsBeforeRetry = host.repo.plugins.records("run", workspaceId).length;
    const pluginRetryResponse = await host.mcpRouter.handleHttpRequest(
      new Request("http://127.0.0.1/mcp/router/claude/plugin-workspace", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: pluginToolName,
            arguments: { input: installed.input },
          },
        }),
      }),
      { executor: "claude", workspaceId, agentId: peer.agentId, pluginOnly: true },
    );
    const pluginRetry = (await pluginRetryResponse.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(pluginRetry.result).toEqual(pluginCall.result);
    expect(host.repo.plugins.records("run", workspaceId)).toHaveLength(runsBeforeRetry);
    const pluginConflictResponse = await host.mcpRouter.handleHttpRequest(
      new Request("http://127.0.0.1/mcp/router/claude/plugin-workspace", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: pluginToolName,
            arguments: { input: "different request" },
          },
        }),
      }),
      { executor: "claude", workspaceId, agentId: peer.agentId, pluginOnly: true },
    );
    const pluginConflict = (await pluginConflictResponse.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(pluginConflict.result.isError).toBe(true);
    await vi.waitFor(
      async () => expect((await peer.plugins!.run(workspaceId, shared.result!.runId!)).result).toBe("river\nmoss"),
      { timeout: 10000 },
    );
    const activePeer = host.repo.agent(peer.agentId)!;
    host.repo.write(() => host.repo.saveAgent({ ...activePeer, permissionMode: "read-only" }));
    expect((await share()).eligible).not.toContain(peer.agentId);
    expect((await share()).agents).toContain(peer.agentId);
    expect(await list()).toBeUndefined();
    expect(
      host.pluginService
        .agentTools(`agent:${peer.agentId}`, workspaceId)
        .some((tool) => tool.installationId === draftId),
    ).toBe(false);
    expect(
      (await client.command("plugin.tool.access", { ...grant, enabled: false, binding: (await share()).binding }))
        .status,
    ).toBe("accepted");
    host.repo.write(() => host.repo.saveAgent(activePeer));
    expect(await list()).toBeUndefined();
    expect((await peer.command("plugin.invoke", invoke)).status).toBe("rejected");
    expect((await client.command("plugin.tool.access", grant)).status).toBe("rejected");

    const builtinTool = host.pluginService
      .agentTools(`agent:${peer.agentId}`, workspaceId)
      .find((tool) => tool.installationId === builtinRankingId && tool.actionId === "open");
    expect(builtinTool).toBeTruthy();
    const cancellation = new AbortController();
    const originalRun = host.pluginService.run.bind(host.pluginService);
    let firstPoll = true;
    const runSpy = vi.spyOn(host.pluginService, "run").mockImplementation((actor, workspace, runId) => {
      const run = originalRun(actor, workspace, runId);
      if (firstPoll) {
        firstPoll = false;
        cancellation.abort();
        host.agentAccess.revokeSession(peer.agentId);
        return { ...run, status: "running" };
      }
      return run;
    });
    try {
      const cancelled = await host.pluginService.invokeAgentTool(
        `agent:${peer.agentId}`,
        workspaceId,
        builtinTool!.id,
        {},
        cancellation.signal,
        "mcp-cancel-revoked-session",
      );
      expect(cancelled).toMatchObject({ status: "outcome_unknown", diagnostic: { code: "outcome_unknown" } });
    } finally {
      runSpy.mockRestore();
    }
    expect(
      (await client.command("plugin.disable", { workspaceId, installationId: draftId, expectedGeneration: 1 })).status,
    ).toBe("accepted");
    expect((await api.list(workspaceId)).items.find((i) => i.installationId === draftId)?.status).toBe("disabled");
    await expect(api.textTrial(workspaceId, installed)).rejects.toThrow();
    expect((await client.command("plugin.safeMode", { workspaceId, expectedRevision: 0, enabled: true })).status).toBe(
      "accepted",
    );
    await expect(api.textTrial(workspaceId, current)).rejects.toThrow();
  },
  60000,
);

it.runIf(supportsDarwinRuntime())(
  "requires local trust before real Bun execution and separate Agent access for the reviewed generation",
  async () => {
    const { prepareBun } = await import("../../plugins/bun-runtime.ts");
    const { api, workspaceId, client, agent, git, browser } = await fixture({
      pluginScripts: createDarwinScriptRuntime(),
      pluginBun: await prepareBun(),
    });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"], {
      cwd: git,
    });
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: git, encoding: "utf8" }).trim();
    const author = await agent("ask");
    const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Revision" })).result!.draftId!;
    const marker = join(git, "started");
    const source = `import {defineHost,schema} from "ramulus";
 import {execFile} from "node:child_process";
 import {promisify} from "node:util";
 import {writeFileSync} from "node:fs";
 import {join} from "node:path";
 export const meta={title:"Local version",uses:["host.full"]} as const;
 export const host=defineHost({tools:{revision:{input:schema.object({}),output:schema.object({commit:schema.string()}),sample:{commit:"example"}}}},
 async ({directory},_options)=>{
  writeFileSync(join(directory,"started"),"yes");
  return {tools:{async revision(_input,ctx){
   const {stdout}=await promisify(execFile)("git",["rev-parse","--short","HEAD"],{cwd:directory,signal:ctx.signal,timeout:3000,maxBuffer:4096});
   return {commit:stdout.trim()};
  }}};
 });`;
    const { blobId } = await author.plugins!.upload(workspaceId, draftId, source);
    expect(
      (
        await author.command("plugin.draft.checkpoint", {
          workspaceId,
          draftId,
          baseRevision: 0,
          files: [{ path: "revision.ts", blobId }],
          deletes: [],
        })
      ).status,
    ).toBe("accepted");
    await vi.waitFor(
      async () => {
        const draft = await api.draft(workspaceId, draftId);
        if (draft.status === "failed") throw Error(JSON.stringify(draft.diagnostic));
        expect(draft.status).toBe("ready");
      },
      { timeout: 12000 },
    );
    const activity = await api.activity(workspaceId, author.agentId);
    expect(activity.run?.result).toEqual({ commit: "example" });
    expect(activity.draft?.quickKeep).toBeUndefined();
    const digest = activity.draft!.previewDigest!;
    const p = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      revision: 1,
      requestedActions: ["revision"],
    });
    const scope = { workspaceId, digest, expectedGeneration: 0 };
    const op = await client.command("plugin.prepare", { ...scope, proposalId: p.result!.proposalId! });
    const activation = await client.command("plugin.activate", { ...scope, operationId: op.result!.operationId! });
    expect(activation.status).toBe("accepted");
    const invoke = {
      workspaceId,
      installationId: draftId,
      actionId: "revision",
      generation: 1,
      input: {},
      resourceRefs: [],
    };
    expect((await client.command("plugin.invoke", invoke)).status).toBe("rejected");
    expect((await author.command("plugin.invoke", invoke)).status).toBe("rejected");
    const agentActions = async () =>
      (await author.plugins!.list(workspaceId)).items.find((i) => i.installationId === draftId)?.actions;
    expect(await agentActions()).toBeUndefined();
    await expect(author.plugins!.describe(workspaceId, draftId, "revision")).rejects.toThrow();
    const review = await api.describe(workspaceId, draftId, "revision");
    expect(review.systemAccess).toMatchObject({ trusted: false, version: "1.4.2", agents: [] });
    const trust = {
      workspaceId,
      installationId: draftId,
      digest,
      expectedGeneration: 1,
      binding: review.systemAccess!.binding,
      trusted: true,
      agents: [] as string[],
    };
    await expect(author.command("plugin.host.trust", trust)).rejects.toThrow();
    await expect(browser().client.command("plugin.host.trust", trust)).resolves.toMatchObject({ status: "rejected" });
    expect((await client.command("plugin.host.trust", { ...trust, binding: "1".repeat(64) })).status).toBe("rejected");
    expect((await client.command("plugin.host.trust", trust)).status).toBe("accepted");
    expect((await author.command("plugin.invoke", invoke)).status).toBe("rejected");
    expect(existsSync(marker)).toBe(false);
    const run = await client.command("plugin.invoke", invoke);
    expect(run.status).toBe("accepted");
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, run.result!.runId!)).toMatchObject({
          status: "succeeded",
          result: { commit },
        }),
      { timeout: 10000 },
    );
    expect(existsSync(marker)).toBe(true);
    expect((await client.command("plugin.host.trust", { ...trust, agents: [author.agentId] })).status).toBe("rejected");
    const refresh = async () => (await api.describe(workspaceId, draftId, "revision")).systemAccess!;
    const granted = await refresh();
    expect(granted).toMatchObject({ trusted: true, members: [], eligible: [author.agentId] });
    expect(
      (await client.command("plugin.host.trust", { ...trust, binding: granted.binding, agents: [author.agentId] }))
        .status,
    ).toBe("accepted");
    expect(await agentActions()).toEqual(["revision"]);
    expect((await author.plugins!.describe(workspaceId, draftId, "revision")).systemAccess).toBeUndefined();
    const native = await author.command("plugin.invoke", invoke);
    expect(native.status).toBe("accepted");
    await vi.waitFor(
      async () =>
        expect(await author.plugins!.run(workspaceId, native.result!.runId!)).toMatchObject({
          status: "succeeded",
          result: { commit },
        }),
      { timeout: 10000 },
    );
    const other = await agent("ask");
    const withPeer = await refresh();
    expect(withPeer.eligible).toContain(other.agentId);
    await expect(other.plugins!.describe(workspaceId, draftId, "revision")).rejects.toThrow();
    expect(
      (
        await client.command("plugin.host.trust", {
          ...trust,
          binding: withPeer.binding,
          agents: [author.agentId, other.agentId],
        })
      ).status,
    ).toBe("accepted");
    expect((await other.plugins!.describe(workspaceId, draftId, "revision")).systemAccess).toBeUndefined();
    const viaPeer = await other.command("plugin.invoke", invoke);
    expect(viaPeer.status).toBe("accepted");
    await vi.waitFor(
      async () => expect((await other.plugins!.run(workspaceId, viaPeer.result!.runId!)).result).toEqual({ commit }),
      { timeout: 10000 },
    );
    const newest = await refresh();
    expect(
      (await client.command("plugin.host.trust", { ...trust, binding: newest.binding, trusted: false })).status,
    ).toBe("accepted");
    expect(
      (await client.command("plugin.host.trust", { ...trust, binding: newest.binding, agents: [author.agentId] }))
        .status,
    ).toBe("rejected");
    expect((await client.command("plugin.host.trust", trust)).status).toBe("rejected");
    expect(await agentActions()).toBeUndefined();
    expect((await author.command("plugin.invoke", invoke)).status).toBe("rejected");
    expect((await client.command("plugin.invoke", invoke)).status).toBe("rejected");
    expect(
      (await client.command("plugin.disable", { workspaceId, installationId: draftId, expectedGeneration: 1 })).status,
    ).toBe("accepted");
    expect((await client.command("plugin.host.trust", trust)).status).toBe("rejected");
  },
  60000,
);

it("binds an anonymous GitHub review to one import and rejects a repository transfer on update", async () => {
  const { pluginSingleSource, parsePluginGithubLink } = await import("@ramulus/core");
  let repositoryId = 401;
  const read = vi.fn<import("./source-transfers.ts").ReadPluginGithub>(async (raw) => {
    const ref = parsePluginGithubLink(raw)!;
    const bundle = await pluginSingleSource("demo.ts", `export const n="${ref.commit}"`, async (text) =>
      digestOf(text),
    );
    return {
      status: "ready",
      bundle,
      origin: {
        kind: "author",
        repositoryId,
        ownerId: 7,
        repository: ref.repository,
        path: "demo.ts",
        commit: ref.commit,
        sourceDigest: bundle.sourceDigest,
      },
    };
  });
  const { workspaceId, api, client, agent } = await fixture({
    pluginScripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() },
    pluginGithubSource: read,
  });
  const url = (n: number) => `https://github.com/demo/public/blob/${String(n).repeat(40)}/demo.ts`;
  const a = await agent("ask");
  await expect(a.plugins!.prepareGithub(workspaceId, url(1))).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  const prepare = async (n: number) => {
    const response = await api.prepareGithub(workspaceId, url(n));
    if (response.status !== "ready") throw Error(response.status);
    const { sourceDigest, handle } = response.ticket;
    return { workspaceId, sourceDigest, handle };
  };
  const input = await prepare(1);
  const first = await client.command("plugin.draft.import", input);
  const draftId = first.result!.draftId!;
  expect(await api.draft(workspaceId, draftId)).toMatchObject({
    sourceOrigin: { repositoryId, revision: 1, commit: "1".repeat(40) },
  });
  expect((await client.command("plugin.draft.import", input)).status).toBe("rejected");
  expect(read).toHaveBeenCalledTimes(1);
  const { hostId, dataEpoch } = await api.editingBase(workspaceId, draftId);
  const replace = { draftId, revision: 1, sourceDigest: input.sourceDigest, hostId, dataEpoch };
  repositoryId = 402;
  expect((await client.command("plugin.draft.import", { ...(await prepare(2)), replace })).status).toBe("rejected");
  repositoryId = 401;
  expect((await client.command("plugin.draft.import", { ...(await prepare(2)), replace })).status).toBe("accepted");
  expect(await api.draft(workspaceId, draftId)).toMatchObject({
    sourceOrigin: { repositoryId, revision: 2, commit: "2".repeat(40) },
  });
  expect((await api.list(workspaceId)).items.some((i) => i.installationId === draftId)).toBe(false);
}, 30000);

it("loads a verified offline registry through the Host service and prepares the exact bundle", async () => {
  const { pluginSingleSource } = await import("@ramulus/core");
  const root = mkdtempSync(join(tmpdir(), "ramulus-registry-host-"));
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  const source = `import {defineAction,schema} from "ramulus";
export const meta={title:"Word",uses:[]};
export const echo=defineAction({id:"echo",uses:[],input:schema.string(),output:schema.string(),run(_ctx,s){return s}});`;
  const bundle = await pluginSingleSource("word.ts", source, async (text) => digestOf(text));
  const raw = JSON.stringify(bundle);
  const bundleDigest = digestOf(raw);
  const index = JSON.stringify({
    format: "ramulus.plugins.registry.v1",
    repositoryId: null,
    ownerId: null,
    commit: null,
    revision: 0,
    entries: [
      {
        summary: "One example",
        attribution: "Authors",
        license: "Apache-2.0",
        id: "word",
        path: "word.ts",
        title: bundle.title,
        files: 1,
        bytes: Buffer.byteLength(source),
        sourceDigest: bundle.sourceDigest,
        bundleDigest,
        features: ["script"],
        risks: [],
        actions: ["echo"],
      },
    ],
  });
  mkdirSync(join(root, "sources"));
  writeFileSync(join(root, "registry.json"), index);
  writeFileSync(join(root, "sources", `${bundleDigest}.json`), raw);
  const request = vi.fn<typeof fetch>();
  const registry = new StaticRegistry({
    directory: root,
    digest: digestOf(index),
    cache: join(root, "cache"),
    request,
  });
  const { api, workspaceId } = await fixture({
    pluginScripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() },
    pluginRegistry: () => registry,
  });

  expect((await api.capabilities()).features).toContain("static-registry");
  const page = await api.registry(workspaceId, "local");
  expect(page).toMatchObject({
    status: "bundled",
    online: false,
    registry: { revision: 0, entries: [{ id: "word", bundleDigest }] },
  });
  const review = await api.prepareRegistry(workspaceId, { id: "word", bundleDigest, revision: 0 });
  expect(review.bundle).toEqual(bundle);
  expect(review.ticket).toMatchObject({ title: "Word", files: 1, sourceDigest: bundle.sourceDigest });
  expect(request).not.toHaveBeenCalled();
}, 30000);

it.runIf(supportsDarwinRuntime())(
  "commits only a reviewed and healthy Bun replacement, preserves the old route after failure and drops Agent grants",
  async () => {
    const { prepareBun } = await import("../../plugins/bun-runtime.ts");
    const { api, workspaceId, client, agent, git } = await fixture({
      pluginScripts: createDarwinScriptRuntime(),
      pluginBun: await prepareBun(),
    });
    const author = await agent("ask");
    const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Upgrade" })).result!.draftId!;
    const stage = async (revision: number, fail = false) => {
      const source = `import {defineHost,schema} from "ramulus";
   import {appendFileSync} from "node:fs";
   import {join} from "node:path";
   export const meta={title:"Change",uses:["host.full"]};
   export const host=defineHost({tools:{revision:{input:schema.object({}),output:schema.string(),sample:"example"}}},async({directory})=>{
     appendFileSync(join(directory,"initializations"),"${revision}");
     ${fail ? 'if(directory)throw Error("init failure");' : ""}
     return {tools:{async revision(){return "version-${revision}"}}};
   });`;
      const { blobId } = await author.plugins!.upload(workspaceId, draftId, source);
      expect(
        (
          await author.command("plugin.draft.checkpoint", {
            workspaceId,
            draftId,
            baseRevision: revision - 1,
            files: [{ path: "revision.ts", blobId }],
            deletes: [],
          })
        ).status,
      ).toBe("accepted");
      await vi.waitFor(
        async () => {
          const draft = await api.draft(workspaceId, draftId);
          if (draft.status === "failed") throw Error(JSON.stringify(draft.diagnostic));
          expect(draft.previewRevision).toBe(revision);
        },
        { timeout: 12000 },
      );
      const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
      const proposalId = (
        await client.command("plugin.propose", {
          workspaceId,
          draftId,
          digest,
          revision,
          requestedActions: ["revision"],
        })
      ).result!.proposalId!;
      const { systemReview, expectedGeneration } = await api.proposal(workspaceId, proposalId);
      const scope = { workspaceId, digest, expectedGeneration };
      if (expectedGeneration) {
        expect(systemReview?.binding).toHaveLength(64);
        expect((await client.command("plugin.prepare", { ...scope, proposalId })).status).toBe("rejected");
      }
      const prepared = await client.command("plugin.prepare", {
        ...scope,
        proposalId,
        ...(systemReview ? { systemReview: systemReview.binding } : {}),
      });
      expect(prepared.status).toBe("accepted");
      return { ...scope, operationId: prepared.result!.operationId! };
    };
    const first = await stage(1);
    expect((await client.command("plugin.activate", first)).status).toBe("accepted");
    const describe = async () => (await api.describe(workspaceId, draftId, "revision")).systemAccess!;
    const trust = {
      workspaceId,
      installationId: draftId,
      digest: first.digest,
      expectedGeneration: 1,
      binding: (await describe()).binding,
      trusted: true,
      agents: [author.agentId],
    };
    expect((await client.command("plugin.host.trust", trust)).status).toBe("accepted");
    const invoke = async (generation: number, version: number) => {
      const reply = await client.command("plugin.invoke", {
        workspaceId,
        installationId: draftId,
        actionId: "revision",
        generation,
        input: {},
        resourceRefs: [],
      });
      expect(reply.status).toBe("accepted");
      await vi.waitFor(
        async () =>
          expect(await api.run(workspaceId, reply.result!.runId!)).toMatchObject({
            status: "succeeded",
            result: `version-${version}`,
          }),
        { timeout: 10000 },
      );
    };
    await invoke(1, 1);
    const marker = () => readFileSync(join(git, "initializations"), "utf8");
    const second = await stage(2, true);
    expect(marker()).toBe("1");
    for (let retry = 0; retry < 2; retry++)
      expect(await client.command("plugin.activate", second)).toMatchObject({
        status: "rejected",
        error: { code: "outcome_unknown" },
      });
    await invoke(1, 1);
    expect(marker()).toBe("12");
    expect((await describe()).agents).toEqual([author.agentId]);
    const third = await stage(3);
    const activated = await client.command("plugin.activate", third);
    expect(activated).toMatchObject({ status: "accepted", result: { generation: "2" } });
    expect(await client.command("plugin.activate", third, activated.commandId)).toEqual(activated);
    expect(await describe()).toMatchObject({ trusted: true, agents: [] });
    await invoke(2, 3);
    expect(marker()).toBe("123");
  },
  60000,
);

it("keeps a private directory local, rechecks the whole tree before import and preserves the reviewed baseline", async () => {
  const { privateDirectory } = await import("../../plugins/private-directory.ts");
  const root = mkdtempSync(join(tmpdir(), "directory-check-"));
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, "word");
  mkdirSync(folder);
  const path = join(folder, "plugin.ts");
  writeFileSync(path, "export const a=1");
  const { api, client, workspaceId, agent, browser } = await fixture({
    pluginScripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() },
    pluginDirectory: privateDirectory({ root, name: "Team", sourceId: "eng" }),
  });
  const remote = browser().client.plugins!;
  expect((await api.capabilities()).features).toContain("private-directory");
  expect((await remote.capabilities()).features).not.toContain("private-directory");
  await expect(remote.directory(workspaceId)).rejects.toThrow();
  const a = await agent("ask");
  await expect(a.plugins!.directory(workspaceId)).rejects.toThrow();
  expect(await api.directory(workspaceId)).toEqual({
    name: "Team",
    sourceId: "eng",
    entries: [{ id: "word", folder: true }],
  });
  const read = async () => {
    const { ticket, origin } = await api.prepareDirectory(workspaceId, { sourceId: "eng", id: "word" });
    expect(origin).toMatchObject({ kind: "directory", name: "Team", sourceId: "eng", id: "word" });
    return { workspaceId, sourceDigest: ticket.sourceDigest, handle: ticket.handle };
  };
  const stale = await read();
  writeFileSync(join(folder, "added.ts"), "export {}");
  expect((await client.command("plugin.draft.import", stale)).status).toBe("rejected");
  const valid = await read();
  const first = await client.command("plugin.draft.import", valid);
  expect(first.status).toBe("accepted");
  const draftId = first.result!.draftId!;
  expect((await api.draft(workspaceId, draftId)).sourceOrigin).toMatchObject({ kind: "directory", revision: 1 });
  const { hostId, dataEpoch } = await api.editingBase(workspaceId, draftId);
  const replace = { draftId, revision: 1, sourceDigest: valid.sourceDigest, hostId, dataEpoch };
  writeFileSync(path, "export const a=2");
  const update = await read();
  expect((await client.command("plugin.draft.import", { ...update, replace })).status).toBe("accepted");
  rmSync(folder, { recursive: true });
  expect((await api.draft(workspaceId, draftId)).sourceOrigin).toMatchObject({
    revision: 2,
    sourceDigest: update.sourceDigest,
  });
  expect((await api.list(workspaceId)).items.some((i) => i.installationId === draftId)).toBe(false);
}, 30000);

it("synchronizes only selected drafts, compares on two Hosts and never repeats an uncertain private write", async () => {
  const { pluginSingleSource, pluginDirectorySource } = await import("@ramulus/core");
  const hash = async (s: string) => digestOf(s);
  const example = (name: string, n: number) => pluginSingleSource(`${name}.ts`, `export const n=${n}`, hash);
  const account = { login: "test", id: 31 };
  const repository = { id: 41, name: "ramulus-plugins", branch: "main" };
  let commit = "a".repeat(40),
    writes = 0,
    lost = false,
    privateRepo = true,
    user = account;
  const history = new Map<string, Map<string, Awaited<ReturnType<typeof example>>>>([[commit, new Map()]]);
  const current = () => history.get(commit)!;
  const connector = vi.fn<import("./sync-port.ts").PersonalGithub>(async () => ({
    account: user,
    async repositories() {
      return { repositories: [repository], more: false };
    },
    async create(check) {
      check();
      return repository;
    },
    async open(repo, at = commit) {
      if (!privateRepo || repo.id !== repository.id) throw Error("wrong repository");
      return {
        head: at,
        entries: [...history.get(at)!.keys()],
        async history() {
          return [...history.keys()];
        },
        async read(id) {
          return history.get(at)!.get(id);
        },
      };
    },
    async commit(_repo, expected, items, check) {
      expect(expected).toBe(commit);
      check();
      const next = new Map(current());
      for (const item of items) if (item.action === "push") next.set(item.id, item.local!);
      writes++;
      commit = String(writes).repeat(40);
      history.set(commit, next);
      if (lost) throw Error("connection lost");
      return commit;
    },
  }));
  async function machine(create = false) {
    const { api, client, workspaceId, browser, restart } = await fixture({
      pluginPersonalGithub: connector,
      pluginScripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() },
    });
    const query = (request: import("@ramulus/core").PluginSyncQuery) => api.personalSync(workspaceId, request);
    const decide = (decision: import("@ramulus/core").PluginSyncDecision, id?: string) =>
      client.command("plugin.sync", { workspaceId, decision }, id);
    const status = () => query({ type: "status" });
    const before = connector.mock.calls.length;
    expect((await api.capabilities()).features).toContain("personal-github");
    await expect(browser().api.personalSync(workspaceId, { type: "account" })).rejects.toThrow();
    expect(await status()).toMatchObject({ binding: null, links: [] });
    expect(connector).toHaveBeenCalledTimes(before);
    const receipt = await decide(create ? { type: "create", account } : { type: "bind", account, repository });
    expect(receipt.status).toBe("accepted");
    const bindingId = receipt.result!.bindingId!;
    const compare = async (drafts: string[]) => {
      const result = await query({ type: "compare", drafts, bindingId });
      if (result.type !== "review") throw Error();
      return result;
    };
    const apply = (handle: string, id?: string) => decide({ type: "apply", bindingId, handle }, id);
    const save = async (bundle: Awaited<ReturnType<typeof example>>, target?: string) => {
      const ticket = await api.prepareSource(workspaceId, JSON.stringify(bundle));
      const base = target ? await api.editingBase(workspaceId, target) : undefined;
      const receipt = await client.command("plugin.draft.import", {
        workspaceId,
        sourceDigest: ticket.sourceDigest,
        handle: ticket.handle,
        ...(base
          ? {
              replace: {
                hostId: base.hostId,
                dataEpoch: base.dataEpoch,
                draftId: base.draftId,
                sourceDigest: base.sourceDigest!,
                revision: base.revision,
              },
            }
          : {}),
      });
      expect(receipt.status).toBe("accepted");
      return receipt.result!.draftId!;
    };
    return { bindingId, save, apply, decide, query, status, compare, restart, workspaceId, api };
  }
  const first = await machine(true);
  const word = await first.save(await example("word", 1));
  await first.save(await example("other", 2));
  const preview = await first.compare([word]);
  expect(preview.items[0]?.action).toBe("push");
  expect(writes).toBe(0);
  expect((await first.apply(preview.handle)).status).toBe("accepted");
  expect([...current().keys()]).toEqual(["word"]);
  expect((await first.apply((await first.compare([word])).handle)).status).toBe("accepted");
  expect(writes).toBe(1);
  const snapshot = commit;
  const next = await pluginDirectorySource(
    "word",
    [
      { path: "plugin.ts", source: "export {}" },
      { path: "util.ts", source: "export const n=2" },
    ],
    hash,
  );
  await first.save(next, word);
  const stale = await first.compare([word]);
  history.set("e".repeat(40), new Map(current()));
  commit = "e".repeat(40);
  expect((await first.apply(stale.handle)).status).toBe("rejected");
  expect(writes).toBe(1);
  const updated = await first.compare([word]);
  lost = true;
  const failed = await first.apply(updated.handle, "private-sync-attempt-001");
  expect(failed.error?.code).toBe("outcome_unknown");
  expect(await first.apply(updated.handle, "private-sync-attempt-001")).toEqual(failed);
  expect(writes).toBe(2);
  lost = false;
  await first.restart();
  const equal = await first.compare([word]);
  expect(equal.items[0]?.action).toBe("same");
  expect((await first.apply(equal.handle)).status).toBe("accepted");
  expect(writes).toBe(2);
  const second = await machine();
  const restore = async (at: string) => {
    const review = await second.query({ type: "restore", id: "word", commit: at, bindingId: second.bindingId });
    if (review.type !== "review") throw Error();
    const receipt = await second.apply(review.handle);
    expect(receipt.status).toBe("accepted");
    return receipt.result!.draftId!;
  };
  const historical = await restore(snapshot);
  expect((await second.api.draft(second.workspaceId, historical)).files).toHaveLength(1);
  const copy = await restore(commit);
  expect((await second.api.draft(second.workspaceId, copy)).files).toHaveLength(2);
  expect(await second.status()).toMatchObject({ links: [] });
  expect((await second.apply((await second.compare([copy])).handle)).status).toBe("accepted");
  await second.save(await example("word", 3), copy);
  expect((await second.apply((await second.compare([copy])).handle)).status).toBe("accepted");
  const pull = await first.compare([word]);
  expect(pull.items[0]?.action).toBe("pull");
  expect((await first.apply(pull.handle)).status).toBe("accepted");
  expect((await first.api.draft(first.workspaceId, word)).files).toHaveLength(1);
  await first.save(await example("word", 4), word);
  await second.save(await example("word", 5), copy);
  expect((await second.apply((await second.compare([copy])).handle)).status).toBe("accepted");
  const conflict = await first.compare([word]);
  expect(conflict.items[0]?.action).toBe("conflict");
  expect((await first.apply(conflict.handle)).status).toBe("rejected");
  privateRepo = false;
  await expect(first.compare([word])).rejects.toThrow();
  privateRepo = true;
  user = { ...account, id: 32 };
  await expect(first.compare([word])).rejects.toThrow();
  expect((await first.decide({ type: "stop", bindingId: first.bindingId, draftId: word })).status).toBe("accepted");
  expect(await first.status()).toMatchObject({ links: [] });
  expect((await first.decide({ type: "disconnect", bindingId: first.bindingId })).status).toBe("accepted");
  expect(await first.status()).toMatchObject({ binding: null, links: [] });
  expect((await first.api.draft(first.workspaceId, word)).revision).toBe(4);
  expect(current().has("word")).toBe(true);
  expect(writes).toBe(4);
}, 60000);
it.runIf(supportsDarwinRuntime())(
  "binds an exclusive service to one human-approved lease, stops it and never replays it",
  async () => {
    const { prepareBun } = await import("../../plugins/bun-runtime.ts");
    const { api, workspaceId, client, agent, git, browser } = await fixture({
      pluginScripts: createDarwinScriptRuntime(),
      pluginBun: await prepareBun(),
    });
    const author = await agent("ask");
    const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Local listener" })).result!
      .draftId!;
    const path = join(git, "events");
    const text = `import {defineHost,schema} from "ramulus";
 import {appendFileSync,writeFileSync,unlinkSync,existsSync} from "node:fs";
 import {join} from "node:path";
 export const meta={title:"Listener",uses:["host.full"]};
 export const host=defineHost({tools:{listen:{input:schema.object({}),output:schema.boolean(),sample:true,service:true}}},
 async({directory})=>({tools:{async listen(_,ctx){
  const path=join(directory,"events");
  writeFileSync(path+".lock","lease",{flag:"wx"});
  appendFileSync(path,"start ");
  await new Promise<void>(resolve=>ctx.signal.addEventListener("abort",()=>resolve(),{once:true}));
  while(existsSync(path+".hold"))await Bun.sleep(10);
  unlinkSync(path+".lock");
  appendFileSync(path,"end ");
  return true;
 }}}));`;
    const { blobId } = await author.plugins!.upload(workspaceId, draftId, text);
    expect(
      (
        await author.command("plugin.draft.checkpoint", {
          workspaceId,
          draftId,
          baseRevision: 0,
          files: [{ path: "plugin.ts", blobId }],
          deletes: [],
        })
      ).status,
    ).toBe("accepted");
    await vi.waitFor(async () => expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "ready" }), {
      timeout: 12000,
    });
    const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
    const proposal = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      revision: 1,
      requestedActions: ["listen"],
    });
    const base = { workspaceId, digest, expectedGeneration: 0 };
    const prepare = await client.command("plugin.prepare", { ...base, proposalId: proposal.result!.proposalId! });
    expect(
      (await client.command("plugin.activate", { ...base, operationId: prepare.result!.operationId! })).status,
    ).toBe("accepted");
    const target = { workspaceId, installationId: draftId, expectedGeneration: 1 };
    const description = async () => (await api.describe(workspaceId, draftId, "listen")).systemAccess!;
    const input = { ...target, serviceId: "listen" };
    const prior = { ...input, seconds: 60, digest, binding: (await description()).binding };
    expect((await client.command("plugin.service.start", prior)).status).toBe("rejected");
    expect(
      (
        await client.command("plugin.host.trust", {
          ...target,
          digest,
          binding: prior.binding,
          agents: [],
          trusted: true,
        })
      ).status,
    ).toBe("accepted");
    const start = { ...prior, binding: (await description()).binding };
    expect((await description()).eligible).toEqual([]);
    expect((await author.plugins!.list(workspaceId)).items.some((i) => i.installationId === draftId)).toBe(false);
    await expect(author.plugins!.describe(workspaceId, draftId, "listen")).rejects.toThrow();
    expect(
      (
        await client.command("plugin.host.trust", {
          ...target,
          digest,
          binding: start.binding,
          agents: [author.agentId],
          trusted: true,
        })
      ).status,
    ).toBe("rejected");
    expect((await client.command("plugin.service.start", prior)).status).toBe("rejected");
    await expect(author.command("plugin.service.start", start)).rejects.toThrow();
    expect((await browser().client.command("plugin.service.start", start)).status).toBe("rejected");
    const invocation = {
      workspaceId,
      installationId: draftId,
      actionId: "listen",
      generation: 1,
      input: {},
      resourceRefs: [],
    };
    expect((await client.command("plugin.invoke", invocation)).status).toBe("rejected");
    expect((await author.command("plugin.invoke", invocation)).status).toBe("rejected");
    expect(existsSync(path)).toBe(false);
    const receipt = await client.command("plugin.service.start", start);
    expect(receipt.status).toBe("accepted");
    const runId = receipt.result!.runId!;
    const events = () => (existsSync(path) ? readFileSync(path, "utf8") : "");
    await vi.waitFor(() => expect(events()).toBe("start "), { timeout: 10000 });
    expect((await description()).service).toMatchObject({ state: "running", runId });
    expect((await client.command("plugin.cancel", { workspaceId, runId })).status).toBe("rejected");
    expect((await client.command("plugin.service.start", start)).status).toBe("rejected");
    expect((await client.command("plugin.service.stop", { ...input, runId: "invalid" })).status).toBe("rejected");
    expect((await client.command("plugin.service.stop", { ...input, runId })).status).toBe("accepted");
    await vi.waitFor(
      async () => {
        expect(events()).toBe("start end ");
        expect((await description()).service).toBeUndefined();
      },
      { timeout: 5000 },
    );
    expect(await api.run(workspaceId, runId)).toMatchObject({ status: "cancelled", systemCall: "stopped" });
    expect((await description()).serviceIssue).toBeUndefined();
    expect(await client.command("plugin.service.start", start, receipt.commandId)).toEqual(receipt);
    expect((await description()).service).toBeUndefined();
    const second = await client.command("plugin.service.start", start);
    expect(second.status).toBe("accepted");
    await vi.waitFor(() => expect(events()).toBe("start end start "), { timeout: 10000 });
    let lease = (await description()).service!;
    const update = async (revision: number, source: string) => {
      const { blobId } = await author.plugins!.upload(workspaceId, draftId, source);
      expect(
        (
          await author.command("plugin.draft.checkpoint", {
            workspaceId,
            draftId,
            baseRevision: revision - 1,
            files: [{ path: "plugin.ts", blobId }],
            deletes: [],
          })
        ).status,
      ).toBe("accepted");
      await waitForBuild(async () =>
        expect(await api.draft(workspaceId, draftId)).toMatchObject({ revision, status: "ready" }),
      );
      const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
      const proposalId = (
        await client.command("plugin.propose", { workspaceId, draftId, digest, revision, requestedActions: ["listen"] })
      ).result!.proposalId!;
      const { systemReview, expectedGeneration } = await api.proposal(workspaceId, proposalId);
      expect(systemReview?.services).toMatchObject([{ actionId: "listen", expiresAt: lease.expiresAt }]);
      const scope = { workspaceId, digest, expectedGeneration };
      const prepared = await client.command("plugin.prepare", {
        ...scope,
        proposalId,
        systemReview: systemReview!.binding,
      });
      expect(prepared.status).toBe("accepted");
      return { ...scope, operationId: prepared.result!.operationId! };
    };
    // A failed factory cannot take the live listener down.
    const broken = await update(
      2,
      text.replace("async({directory})=>(", "async({directory})=>{throw Error();return (").replace("}}}));", "}}})});"),
    );
    expect((await client.command("plugin.activate", broken)).status).toBe("rejected");
    expect((await description()).service).toEqual(lease);
    expect(events()).toBe("start end start ");
    // Keep cleanup open until a competing operator stop has committed.
    const concurrent = await update(3, text.replace('"start "', '"race "'));
    writeFileSync(`${path}.hold`, "test");
    const activation = client.command("plugin.activate", concurrent);
    try {
      await vi.waitFor(async () => expect((await description()).service?.state).toBe("stopping"), { timeout: 10000 });
      expect((await client.command("plugin.service.stop", { ...input, runId: lease.runId })).status).toBe("accepted");
    } finally {
      rmSync(`${path}.hold`, { force: true });
    }
    expect((await activation).status).toBe("accepted");
    expect((await description()).service).toBeUndefined();
    expect(events()).toBe("start end start end ");
    const again = await client.command("plugin.service.start", {
      ...input,
      expectedGeneration: 2,
      seconds: 60,
      digest: concurrent.digest,
      binding: (await description()).binding,
    });
    expect(again.status).toBe("accepted");
    await vi.waitFor(() => expect(events()).toBe("start end start end race "), { timeout: 10000 });
    lease = (await description()).service!;
    const changed = await update(
      4,
      text.replace('"start "', '"new "').replace("return true;", 'throw Error("release failed");'),
    );
    const applied = await client.command("plugin.activate", changed);
    expect(applied.status).toBe("accepted");
    await vi.waitFor(() => expect(events()).toBe("start end start end race end new "), { timeout: 10000 });
    expect(await api.run(workspaceId, lease.runId)).toMatchObject({ systemCall: "stopped", status: "cancelled" });
    const resumed = (await description()).service!;
    expect(resumed.runId).not.toBe(lease.runId);
    expect(resumed.expiresAt).toBe(lease.expiresAt);
    expect(await client.command("plugin.activate", changed, applied.commandId)).toEqual(applied);
    expect((await description()).service).toEqual(resumed);
    // A throwing cleanup must never admit the next listener.
    const rejected = await update(5, text.replace('"start "', '"unsafe "'));
    expect((await client.command("plugin.activate", rejected)).status).toBe("rejected");
    await vi.waitFor(async () => expect((await description()).serviceIssue).toBe("outcome_unknown"), { timeout: 5000 });
    const unknown = await description();
    const unknownRunId = unknown.serviceIssueRunId;
    expect(unknownRunId).toBeTruthy();
    const currentInstallation = (await api.describe(workspaceId, draftId, "listen")).installation;
    const reconciled = await client.command("plugin.service.reconcile", {
      ...input,
      expectedGeneration: currentInstallation.generation,
      digest: currentInstallation.digest,
      binding: unknown.binding,
      runId: unknownRunId!,
    });
    expect(reconciled.status).toBe("accepted");
    expect((await description()).serviceIssue).toBeUndefined();
    expect(await api.run(workspaceId, unknownRunId!)).toMatchObject({
      status: "outcome_unknown",
      serviceRecovery: { commandId: reconciled.commandId },
    });
    expect(currentInstallation.generation).toBe(3);
    expect(events()).toBe("start end start end race end new end ");
    expect((await client.command("plugin.service.stop", { ...input, runId })).status).toBe("rejected");
    expect((await client.command("plugin.safeMode", { workspaceId, enabled: true, expectedRevision: 0 })).status).toBe(
      "accepted",
    );
    expect((await client.command("plugin.service.start", start)).status).toBe("rejected");
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "confirms each registered operation once without granting runtime access to its author",
  async () => {
    const run = vi.fn(async (_directory: string, _id: string, signal: AbortSignal, dispatch: () => void) => {
      signal.throwIfAborted();
      dispatch();
      return true;
    });
    const options: Partial<HostOptions> = {
      pluginScripts: createDarwinScriptRuntime(),
      pluginOperations: {
        lookup: (_dir, id) => (id === "health" ? { kind: "health", url: "http://127.0.0.1:5001/status" } : undefined),
        run,
      },
    };
    const { api, client, workspaceId, agent, browser, restart } = await fixture(options);
    const author = await agent("ask");
    const source = `import {defineOperation,defineAction,schema} from "ramulus";
 export const meta={title:"Health",uses:["connector.call"]};
 export const health=defineOperation({id:"probe",opRef:"health",capability:"connector.call",sample:false});
 export const echo=defineAction({id:"echo",uses:[],input:schema.string(),output:schema.string(),run(_,s){return s}});`;
    const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Health" })).result!.draftId!;
    const { blobId } = await author.plugins!.upload(workspaceId, draftId, source);
    await author.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.ts", blobId }],
      deletes: [],
    });
    await waitForBuild(async () => expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "ready" }));
    const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
    const sample = await author.command("plugin.preview.start", {
      workspaceId,
      draftId,
      revision: 1,
      mode: "sample",
      actionId: "probe",
    });
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, sample.result!.runId!)).toMatchObject({ status: "succeeded", result: false }),
      { timeout: 6000 },
    );
    const proposal = await author.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      revision: 1,
      requestedActions: ["probe", "echo"],
    });
    const base = { workspaceId, digest, expectedGeneration: 0 };
    const prepare = await client.command("plugin.prepare", { ...base, proposalId: proposal.result!.proposalId! });
    expect(
      (await client.command("plugin.activate", { ...base, operationId: prepare.result!.operationId! })).status,
    ).toBe("accepted");
    const installed = { workspaceId, installationId: draftId, actionId: "probe" };
    expect(
      (await client.command("plugin.invoke", { ...installed, generation: 1, input: {}, resourceRefs: [] })).status,
    ).toBe("rejected");
    expect((await author.plugins!.list(workspaceId)).items.find((x) => x.installationId === draftId)?.actions).toEqual([
      "echo",
    ]);
    await expect(author.plugins!.describe(workspaceId, draftId, "probe")).rejects.toThrow();
    const describe = async () => (await api.describe(workspaceId, draftId, "probe")).operation!;
    const review = await describe();
    expect(review.target.kind).toBe("health");
    const confirm = { ...installed, digest, expectedGeneration: 1, handle: review.handle };
    await expect(author.command("plugin.operation.run", confirm)).rejects.toThrow();
    expect((await browser().client.command("plugin.operation.run", confirm)).status).toBe("rejected");
    expect((await client.command("plugin.operation.run", { ...confirm, digest: "2".repeat(64) })).status).toBe(
      "rejected",
    );
    expect(run).not.toHaveBeenCalled();
    const receipt = await client.command("plugin.operation.run", confirm);
    expect(receipt.status).toBe("accepted");
    expect(await client.command("plugin.operation.run", confirm, receipt.commandId)).toEqual(receipt);
    expect((await client.command("plugin.operation.run", confirm)).status).toBe("rejected");
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, receipt.result!.runId!)).toMatchObject({ status: "succeeded", result: true }),
      { timeout: 5000 },
    );
    const stale = await describe();
    for (const enabled of [true, false])
      expect(
        (await client.command("plugin.safeMode", { workspaceId, expectedRevision: enabled ? 0 : 1, enabled })).status,
      ).toBe("accepted");
    expect((await client.command("plugin.operation.run", { ...confirm, handle: stale.handle })).status).toBe(
      "rejected",
    );
    expect(run).toHaveBeenCalledTimes(1);

    const beforeRestart = await describe();
    delete options.pluginOperations;
    await restart();
    const item = (await api.list(workspaceId)).items.find((x) => x.installationId === draftId);
    expect(item).toMatchObject({ unavailableActions: ["probe"] });
    expect(item?.unavailable).toBeUndefined();
    expect((await client.command("plugin.operation.run", { ...confirm, handle: beforeRestart.handle })).status).toBe(
      "rejected",
    );
    const echo = await client.command("plugin.invoke", {
      ...installed,
      actionId: "echo",
      generation: 1,
      input: "local only",
      resourceRefs: [],
    });
    expect(echo.status).toBe("accepted");
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, echo.result!.runId!)).toMatchObject({
          status: "succeeded",
          result: "local only",
        }),
      { timeout: 6000 },
    );
    expect(run).toHaveBeenCalledTimes(1);
  },
  40000,
);

it("binds a selected directory and rejects a stale batch before any file is changed", async () => {
  const { client, workspaceId, git } = await fixture({
    pluginScripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() },
  });
  mkdirSync(join(git, "src"));
  const sourcePath = join(git, "src", "entry.ts");
  writeFileSync(sourcePath, "export const value = 1;\n");

  const opened = await client.command("plugin.workspace.root.open", { workspaceId, rootPath: "" });
  expect(opened.status).toBe("accepted");
  const root = JSON.parse(opened.result!.workspaceRoot!);
  expect(root.rootPath).toBe("");

  const createOperations = [
    { type: "create" as const, path: "generated.ts", kind: "file" as const, text: "one\n" },
    { type: "rename" as const, from: "generated.ts", to: "moved.ts" },
    { type: "delete" as const, path: "moved.ts" },
  ];
  const createdPreview = await client.command("plugin.workspace.batch.preview", {
    workspaceId,
    handle: root.handle,
    operations: createOperations,
  });
  expect(createdPreview.status).toBe("accepted");
  const createdPlan = JSON.parse(createdPreview.result!.workspacePreview!);
  const created = await client.command("plugin.workspace.batch.apply", {
    workspaceId,
    handle: root.handle,
    requestDigest: createdPlan.requestDigest,
    operations: createOperations,
  });
  expect(created.status).toBe("accepted");
  expect(created.result).toMatchObject({ applied: "3" });
  expect(existsSync(join(git, "generated.ts"))).toBe(false);
  expect(existsSync(join(git, "moved.ts"))).toBe(false);

  const version = `sha256:${createHash("sha256").update(readFileSync(sourcePath)).digest("hex").slice(0, 24)}`;
  const staleOperations = [
    {
      type: "replace" as const,
      path: "src/entry.ts",
      text: "export const value = 2;\n",
      expectedVersion: version,
    },
    { type: "create" as const, path: "should-not-exist.ts", kind: "file" as const, text: "blocked\n" },
  ];
  const stalePreview = await client.command("plugin.workspace.batch.preview", {
    workspaceId,
    handle: root.handle,
    operations: staleOperations,
  });
  expect(stalePreview.status).toBe("accepted");
  const stalePlan = JSON.parse(stalePreview.result!.workspacePreview!);
  writeFileSync(sourcePath, "external edit\n");
  const rejected = await client.command("plugin.workspace.batch.apply", {
    workspaceId,
    handle: root.handle,
    requestDigest: stalePlan.requestDigest,
    operations: staleOperations,
  });
  expect(rejected.status).toBe("rejected");
  expect(rejected.error?.code).toBe("scope_changed");
  expect(readFileSync(sourcePath, "utf8")).toBe("external edit\n");
  expect(existsSync(join(git, "should-not-exist.ts"))).toBe(false);

  mkdirSync(join(git, "selected"));
  const selected = await client.command("plugin.workspace.root.open", { workspaceId, rootPath: "selected" });
  const selectedRoot = JSON.parse(selected.result!.workspaceRoot!);
  const rootOperations = [{ type: "create" as const, path: "inside.txt", kind: "file" as const, text: "x" }];
  const rootPreview = await client.command("plugin.workspace.batch.preview", {
    workspaceId,
    handle: selectedRoot.handle,
    operations: rootOperations,
  });
  const rootPlan = JSON.parse(rootPreview.result!.workspacePreview!);
  renameSync(join(git, "selected"), join(git, "selected-old"));
  mkdirSync(join(git, "selected"));
  const rootRejected = await client.command("plugin.workspace.batch.apply", {
    workspaceId,
    handle: selectedRoot.handle,
    requestDigest: rootPlan.requestDigest,
    operations: rootOperations,
  });
  expect(rootRejected.status).toBe("rejected");
  expect(rootRejected.error?.code).toBe("scope_changed");
  expect(existsSync(join(git, "selected", "inside.txt"))).toBe(false);
}, 30000);

it("allows a create-then-replace plan and requires versions for existing entries", async () => {
  const { client, workspaceId, git } = await fixture({
    pluginScripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() },
  });
  const api = client.plugins!;
  const root = await api.openWorkspaceRoot(workspaceId, "");
  const operations = [
    { type: "create" as const, path: "generated.ts", kind: "file" as const, text: "first\n" },
    { type: "replace" as const, path: "generated.ts", text: "second\n" },
  ];
  const preview = await api.previewWorkspaceBatch(workspaceId, {
    handle: root.handle,
    operations,
  });
  const applied = await api.applyWorkspaceBatch(workspaceId, {
    handle: root.handle,
    requestDigest: preview.requestDigest,
    operations,
  });
  expect(applied.applied).toBe(2);
  expect(readFileSync(join(git, "generated.ts"), "utf8")).toBe("second\n");

  await expect(
    api.previewWorkspaceBatch(workspaceId, {
      handle: root.handle,
      operations: [{ type: "rename" as const, from: "work.ts", to: "renamed.ts" }],
    }),
  ).rejects.toThrow("scope_changed");
  expect(existsSync(join(git, "work.ts"))).toBe(true);
  expect(existsSync(join(git, "renamed.ts"))).toBe(false);

  const version = `sha256:${createHash("sha256")
    .update(readFileSync(join(git, "work.ts")))
    .digest("hex")
    .slice(0, 24)}`;
  await expect(
    api.previewWorkspaceBatch(workspaceId, {
      handle: root.handle,
      operations: [
        { type: "rename" as const, from: "work.ts", to: "renamed.ts", expectedVersion: version },
        { type: "delete" as const, path: "work.ts", expectedVersion: version },
      ],
    }),
  ).rejects.toThrow("scope_changed");
}, 30000);
