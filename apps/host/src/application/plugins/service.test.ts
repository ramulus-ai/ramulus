import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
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
import {
  createDefaultCompanionInstanceConfig,
  PLUGIN_HOME,
  PluginAction,
  PluginCommand,
  type PluginDraft,
  type PluginRun,
  type PluginValueSchema,
  pluginAutomationControls,
  pluginReviewRole,
  Routes,
} from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { createHost, type HostOptions } from "../../host.ts";
import { darwinPiReviewProcess } from "../../plugins/darwin-sandbox.ts";
import { createEngineReviews } from "../../plugins/engine-review.ts";
import { createGithubDrafts } from "../../plugins/github-drafts.ts";
import { createMagpieReviews } from "../../plugins/magpie-review.ts";
import { createDarwinScriptRuntime, supportsDarwinRuntime } from "../../plugins/quickjs-runner.ts";
import { StaticRegistry } from "../../plugins/registry.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { reviewRuntime, reviewSource } from "../../testing/plugin-view.ts";
import { digestOf, sourceDigest } from "./build.ts";
import { builtinRankingId, PluginCatalogService } from "./catalog.ts";
import { type PluginActor, PluginContext } from "./context.ts";
import { type PluginScriptRuntime, ScriptBudgetError, type ScriptPlan } from "./scripts.ts";
import { PluginService, pluginAgentToolId } from "./service.ts";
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
  function companion(input: Partial<Parameters<typeof host.agentAccess.issueCompanionToken>[0]> = {}) {
    const { companionId = "companion-test", turnId = "turn-main", role = "main" } = input;
    if (!host.repo.companion(companionId)) {
      const config = createDefaultCompanionInstanceConfig({
        companionId,
        hostId: host.hostId,
        dataEpoch: host.identity.identity.dataEpoch,
        slug: companionId,
        isPrimary: false,
        workspacePath: join(root, companionId),
      });
      host.repo.write(() => host.repo.saveCompanion(config));
    }
    const { token } = host.agentAccess.issueCompanionToken({ companionId, turnId, role, ...input });
    const socket = createApp(host, { agentSocket: true });
    const agent = createHostClient({
      baseUrl,
      agentToken: token,
      retryDelaysMs: [],
      fetch: (input, init) => Promise.resolve(socket.fetch(new Request(input, init))),
    });
    return Object.assign(agent, { companionId, turnId, authority: `companion:${companionId}:${turnId}` });
  }
  return {
    companion,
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

it("admits one authorized plugin copy with a new conversation and isolates the source and its return", async () => {
  let now = Date.now();
  const { client, api, host, currentAgent, workspaceId, browser, adapter, restart } = await fixture({
    pluginScripts: reviewRuntime(),
    runtime: { now: () => now },
  });
  expect(host.snapshot().host.compatibility?.features).toContain("plugin-script-loader-v1");
  await host.executors.refresh();
  const original = (await client.command("plugin.draft.create", { workspaceId, title: "My private draft" })).result!
    .draftId!;
  const files = await Promise.all(
    [
      ["plugin.tsx", reviewSource("First")],
      ["lib/util.ts", "export const a=123"],
    ].map(async ([path, text]) => ({
      path: path!,
      blobId: (await api.upload(workspaceId, original, text!)).blobId,
    })),
  );
  expect(
    (
      await client.command("plugin.draft.checkpoint", {
        workspaceId,
        draftId: original,
        baseRevision: 0,
        files,
        deletes: [],
      })
    ).status,
  ).toBe("accepted");
  const { hostId, dataEpoch, sourceDigest } = await api.editingBase(workspaceId, original);
  const pluginDraft = { hostId, dataEpoch, sourceDigest: sourceDigest!, draftId: original, workspaceId, revision: 1 };
  const create = {
    workspaceId,
    pluginDraft,
    executor: "claude",
    model: null,
    effort: null,
    permissionMode: "ask" as const,
    parentId: null,
    text: "Shorten this",
    mentions: [],
  };
  const other = browser();
  for (const invalid of [
    { ...pluginDraft, sourceDigest: "0".repeat(64) },
    { ...pluginDraft, dataEpoch: "other" },
    { ...pluginDraft, revision: 2 },
  ]) {
    expect((await client.command("agent.create", { ...create, pluginDraft: invalid })).error?.code).toBe(
      "draft_conflict",
    );
  }
  expect((await client.command("agent.create", { ...create, permissionMode: "read-only" })).status).toBe("rejected");
  expect((await other.client.command("agent.create", create)).status).toBe("rejected");
  expect(host.repo.agentsByWorkspace(workspaceId)).toHaveLength(0);
  const cursor = (await other.api.list(workspaceId)).seq;
  const receipt = await client.command("agent.create", create);
  expect(receipt).toMatchObject({ status: "accepted" });
  const agentId = receipt.result!.agentId!;
  expect(await client.command("agent.create", create, receipt.commandId)).toEqual(receipt);
  const sender = currentAgent(agentId);
  const author = sender.plugins!;
  const copies = await author.drafts(workspaceId);
  expect(copies.items).toHaveLength(1);
  const copy = copies.items[0]!.draftId;
  expect(copy).not.toBe(original);
  expect((await api.activity(workspaceId, agentId)).editOriginal).toEqual(pluginDraft);
  expect((await author.activity(workspaceId, agentId)).editOriginal).toBeUndefined();
  expect((await other.api.conversationDrafts(workspaceId, agentId)).items).toEqual([]);
  expect((await other.api.activity(workspaceId, agentId)).draft).toBeNull();
  await expect(other.api.revision(workspaceId, copy, 1, "lib/util.ts")).rejects.toThrow();
  await expect(author.draft(workspaceId, original)).rejects.toThrow();
  expect((await author.revision(workspaceId, copy, 1, "lib/util.ts")).source).toBe("export const a=123");
  expect(
    (await sender.command("plugin.draft.fork", { workspaceId, draftId: copy, revision: 1, title: "Another" })).status,
  ).toBe("rejected");
  expect((await sender.command("agent.create", create)).status).toBe("rejected");
  const { blobId } = await author.upload(workspaceId, copy, reviewSource("Changed"));
  expect(
    (
      await sender.command("plugin.draft.checkpoint", {
        workspaceId,
        draftId: copy,
        baseRevision: 1,
        files: [{ path: "plugin.tsx", blobId }],
        deletes: ["lib/util.ts"],
      })
    ).status,
  ).toBe("accepted");
  await waitForBuild(async () => expect((await author.draft(workspaceId, copy)).previewRevision).toBe(2));
  const runId = (await author.draft(workspaceId, copy)).runId!;
  const frame = (await api.run(workspaceId, runId)).frame!;
  expect((await author.run(workspaceId, runId)).frame).toEqual(frame);
  const toggle = frame.root.kind === "panel" && frame.root.children[0];
  if (!toggle || toggle.kind !== "toggle") throw Error("missing_toggle");
  const input = {
    workspaceId,
    instance: runId,
    generation: frame.generation,
    revision: frame.revision,
    event: toggle.event,
    value: !toggle.checked,
  };
  await expect(other.api.run(workspaceId, runId)).rejects.toThrow();
  expect((await other.client.command("plugin.input", input)).error?.code).toBe("not_found");
  const expected = expect.arrayContaining([
    expect.objectContaining({ type: "plugin.draft.changed", resourceId: copy }),
    expect.objectContaining({ type: "plugin.preview.ready", resourceId: copy }),
    expect.objectContaining({ type: "plugin.run.changed", resourceId: runId }),
  ]);
  expect((await api.changes(workspaceId, cursor)).events).toEqual(expected);
  expect((await author.changes(workspaceId, cursor)).events).toEqual(expected);
  expect((await api.changes(PLUGIN_HOME, cursor)).events.map((e) => e.resourceId)).not.toContain(copy);
  // The first SSE frame replays the build. The next one follows a live callback.
  const stop = new AbortController();
  const stream = other.api.events(workspaceId, cursor, AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]));
  try {
    expect((await stream.next()).value).toMatchObject({ events: [] });
    expect((await client.command("plugin.input", input)).status).toBe("accepted");
    expect((await stream.next()).value).toMatchObject({ events: [] });
  } finally {
    stop.abort();
    await stream.return(undefined);
  }
  await waitForBuild(async () => expect((await api.run(workspaceId, runId)).frame?.revision).toBe(2));
  const returned = await api.exportSource(workspaceId, copy, 2);
  expect(returned.files).toHaveLength(1);
  expect((await api.draft(workspaceId, original)).sourceDigest).toBe(sourceDigest);
  const apply = { workspaceId, original: pluginDraft, draftId: copy, revision: 2, sourceDigest: returned.sourceDigest };
  expect((await other.client.command("plugin.draft.applyCopy", apply)).status).toBe("rejected");
  await expect(sender.command("plugin.draft.applyCopy", apply)).rejects.toMatchObject({
    status: 403,
    code: "human_only",
  });
  expect((await client.command("plugin.draft.applyCopy", { ...apply, revision: 1 })).error?.code).toBe(
    "draft_conflict",
  );
  const accepted = await client.command("plugin.draft.applyCopy", apply);
  expect(accepted).toMatchObject({
    status: "accepted",
    result: { draftId: original, revision: "2", sourceDigest: returned.sourceDigest },
  });
  expect(await client.command("plugin.draft.applyCopy", apply, accepted.commandId)).toEqual(accepted);
  expect((await client.command("plugin.draft.applyCopy", apply)).error?.code).toBe("draft_conflict");
  const nextBase = (await api.activity(workspaceId, agentId)).editOriginal!;
  expect(nextBase).toEqual({ ...pluginDraft, revision: 2, sourceDigest: returned.sourceDigest });
  const shared = (await sender.command("plugin.draft.create", { workspaceId, title: "Another tool" })).result!.draftId!;
  const visibleCard = async (viewer: typeof api) => {
    const card = await viewer.activity(workspaceId, agentId);
    expect(card).toMatchObject({ draft: { draftId: shared }, conversationDraftCount: 1 });
    expect(card.editOriginal).toBeUndefined();
    expect((await viewer.conversationDrafts(workspaceId, agentId)).items.map((d) => d.draftId)).toEqual([shared]);
  };
  expect((await api.activity(workspaceId, agentId)).conversationDraftCount).toBe(2);
  await visibleCard(other.api);
  const edited = (await author.upload(workspaceId, copy, reviewSource("Again"))).blobId;
  const next = await sender.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId: copy,
    baseRevision: 2,
    files: [{ path: "plugin.tsx", blobId: edited }],
    deletes: [],
  });
  await waitForBuild(async () => expect((await author.draft(workspaceId, copy)).previewRevision).toBe(3));
  // The latest edit is now private. Other operators should retain their own
  // visible entry point even when they reconnect and read the card afresh.
  expect(await api.activity(workspaceId, agentId)).toMatchObject({
    draft: { draftId: copy },
    conversationDraftCount: 2,
    editOriginal: nextBase,
  });
  await visibleCard(other.api);
  await visibleCard(browser().api);
  const latest = (await author.draft(workspaceId, copy)).runId!;
  const fromCopy = {
    workspaceId,
    draftId: copy,
    revision: 3,
    original: nextBase,
    sourceDigest: next.result!.sourceDigest!,
  };
  expect(
    (
      await client.command("plugin.draft.checkpoint", {
        workspaceId,
        draftId: original,
        baseRevision: 2,
        files,
        deletes: [],
      })
    ).status,
  ).toBe("accepted");
  expect((await client.command("plugin.draft.applyCopy", fromCopy)).error?.code).toBe("draft_conflict");
  expect((await api.draft(workspaceId, original)).sourceDigest).toBe(sourceDigest);
  expect((await api.draftActivity(workspaceId, original)).installation).toBeNull();
  expect((await client.command("agent.create", create)).error?.code).toBe("draft_conflict");
  (await adapter.waitForSend(1)).emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(host.repo.agent(agentId)?.state).toBe("idle"));
  expect(
    (await other.client.command("agent.send", { agentId, text: "New user", mentions: [], mode: "queue" })).status,
  ).toBe("accepted");
  const switched = currentAgent(agentId).plugins!;
  expect((await switched.drafts(workspaceId)).items.map((d) => d.draftId)).toEqual([shared]);
  await expect(switched.revision(workspaceId, copy, 2, "plugin.tsx")).rejects.toThrow();
  await expect(switched.run(workspaceId, latest)).rejects.toThrow();
  const sharedOnly = [{ type: "plugin.draft.changed", resourceId: shared }];
  expect((await switched.changes(workspaceId, cursor)).events).toMatchObject(sharedOnly);
  now += 300001;
  expect((await api.run(workspaceId, latest)).frame).toBeUndefined();
  expect((await api.changes(workspaceId, cursor)).events).toContainEqual(
    expect.objectContaining({ type: "plugin.access.changed", resourceId: latest, status: "expired" }),
  );
  await expect(other.api.run(workspaceId, latest)).rejects.toThrow();
  const deletion = await client.command("plugin.draft.delete", { workspaceId, agentId, draftId: copy, revision: 3 });
  expect(deletion.status).toBe("accepted");
  expect((await other.api.changes(workspaceId, cursor)).events).toMatchObject(sharedOnly);
  await visibleCard(other.api);
  await expect(switched.run(workspaceId, latest)).rejects.toThrow();
  const invalidations = (await switched.changes(workspaceId, cursor)).events;
  expect(invalidations).toMatchObject([
    ...sharedOnly,
    { type: "plugin.access.changed", resourceId: "workspace", revision: 0 },
  ]);
  expect(invalidations[1]).not.toHaveProperty("commandId");
  await restart();
  const peer = browser().api;
  expect((await peer.changes(workspaceId, cursor)).events).toMatchObject(sharedOnly);
  await visibleCard(peer);
  await expect(peer.run(workspaceId, runId)).rejects.toThrow();
  await expect(peer.run(workspaceId, latest)).rejects.toThrow();
}, 30000);

it("qualifies a private Host once on demand without blocking builtins or safety", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const loadPrivatePlugins = vi.fn(async () => {
    await gate;
    return { pluginScripts: reviewRuntime() };
  });
  const { api, host, workspaceId, client } = await fixture({ loadPrivatePlugins });
  expect(host.snapshot().host.compatibility?.features).toContain("plugin-script-loader-v1");
  expect((await api.list(workspaceId)).items.map((item) => item.installationId)).toEqual([builtinRankingId]);
  await api.tools(workspaceId);
  expect(host.pluginService.support().entries).toEqual(["builtin"]);
  expect(loadPrivatePlugins).not.toHaveBeenCalled();
  const readers = Array.from({ length: 10 }, () => api.capabilities());
  const create = client.command("plugin.draft.create", { workspaceId, title: "First draft" });
  await vi.waitFor(() => expect(loadPrivatePlugins).toHaveBeenCalledTimes(1));
  expect(host.pluginService.support().entries).toEqual(["builtin"]);
  const safety = await client.command("plugin.safeMode", { workspaceId, expectedRevision: 0, enabled: true });
  expect(safety.status).toBe("accepted");
  expect((await client.command("plugin.safeMode", { workspaceId, expectedRevision: 1, enabled: false })).status).toBe(
    "accepted",
  );
  release();
  expect((await Promise.all(readers)).every((entry) => entry.entries.includes("script"))).toBe(true);
  expect((await create).status).toBe("accepted");
  expect(loadPrivatePlugins).toHaveBeenCalledTimes(1);
});

it("lets a Companion resume its own drafts across turns without reusing a lease or receipt", async () => {
  const loadPrivatePlugins = vi.fn(async () => ({ pluginScripts: reviewRuntime() }));
  const { host, api, client, workspaceId, companion } = await fixture({ loadPrivatePlugins });
  const author = companion();
  const { companionId, turnId, authority } = author;
  expect((await author.plugins!.capabilities()).entries).toContain("script");
  expect(loadPrivatePlugins).toHaveBeenCalledTimes(1);
  const created = await author.command("plugin.draft.create", { workspaceId, title: "First draft" });
  expect(created.status).toBe("accepted");
  const draftId = created.result!.draftId!;
  expect(await author.getReceipt!(created.commandId)).toEqual(created);
  expect((await api.activity(workspaceId, companionId)).draft?.draftId).toBe(draftId);
  expect((await api.conversationDrafts(workspaceId, companionId)).items).toHaveLength(1);
  const other = companion({ companionId: "companion-other", turnId: "other" });
  await expect(other.plugins!.draft(workspaceId, draftId)).rejects.toThrow();
  const stop = vi.fn();
  const watcher = host.pluginService.watchSource(authority, workspaceId, stop);
  expect(watcher.active()).toBe(true);
  expect(host.agentAccess.rebindCompanionTurn(turnId, { companionId, role: "main", turnId: "next" })).toBeTruthy();
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(watcher.active()).toBe(false);
  watcher.close();
  expect(await author.getReceipt!(created.commandId)).toBeNull();
  expect((await author.plugins!.drafts(workspaceId)).items[0]?.draftId).toBe(draftId);
  const { blobId } = await author.plugins!.upload(workspaceId, draftId, reviewSource("Review"));
  const checkpoint = await author.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  expect(checkpoint.status).toBe("accepted");
  await waitForBuild(async () => expect((await api.activity(workspaceId, companionId)).draft?.status).toBe("ready"));
  const draft = await author.plugins!.draft(workspaceId, draftId);
  const proposal = await author.command("plugin.propose", {
    workspaceId,
    draftId,
    revision: 1,
    digest: draft.previewDigest!,
    requestedActions: ["open"],
  });
  expect(proposal.status).toBe("accepted");
  const prepare = {
    workspaceId,
    proposalId: proposal.result!.proposalId!,
    digest: draft.previewDigest!,
    expectedGeneration: 0,
  };
  await expect(author.command("plugin.prepare", prepare)).rejects.toMatchObject({ status: 403 });
  expect((await api.proposal(workspaceId, prepare.proposalId)).draftId).toBe(draftId);
  const prepared = await client.command("plugin.prepare", prepare);
  expect(prepared.status).toBe("accepted");
  const activated = await client.command("plugin.activate", {
    workspaceId,
    digest: prepare.digest,
    operationId: prepared.result!.operationId!,
    expectedGeneration: 0,
  });
  expect(activated.status).toBe("accepted");
  host.agentAccess.revokeCompanionTurn("next");
  const returning = companion({ turnId: "return" });
  expect((await returning.plugins!.list(workspaceId)).items.some((item) => item.installationId === draftId)).toBe(true);
  expect((await other.plugins!.list(workspaceId)).items.some((item) => item.installationId === draftId)).toBe(false);
}, 30000);

it("lets a running Companion Worker inspect plugins only in its assigned workspace", async () => {
  const { host, client, companion, workspaceId } = await fixture({ pluginScripts: reviewRuntime() });
  const author = companion();
  const workerId = "worker-bound";
  const siblingId = "w-sibling";
  const workspace = host.repo.workspace(workspaceId)!;
  const now = Date.now();
  host.repo.write(() => {
    host.repo.saveWorkspace({ ...workspace, id: siblingId, path: join(workspace.path, "sibling") });
    host.repo.saveCompanionWorker({
      workerId,
      companionId: author.companionId,
      taskId: "task-test",
      matterId: null,
      coordinationId: null,
      workspaceRef: { workspaceId },
      title: "Worker",
      brief: "Inspect",
      scratchRelDir: "scratch/task-test/worker-bound",
      status: "running",
      executor: "claude",
      model: null,
      latestProgress: null,
      reportSummary: null,
      reportArtifacts: [],
      createdAt: now,
      updatedAt: now,
      endedAt: null,
    });
  });
  const worker = companion({ role: "worker", workerId, turnId: "worker-running" });
  expect((await author.plugins!.list(siblingId)).items.length).toBeGreaterThan(0);
  expect((await worker.plugins!.list(workspaceId)).items.some((item) => item.origin === "builtin")).toBe(true);
  await expect(worker.plugins!.list(siblingId)).rejects.toThrow();
  await expect(worker.command("plugin.draft.create", { workspaceId, title: "Draft" })).rejects.toThrow();
  const record = host.repo.companionWorker(workerId)!;
  host.repo.write(() => host.repo.saveCompanionWorker({ ...record, status: "idle" }));
  await expect(worker.plugins!.list(workspaceId)).rejects.toThrow();
  expect((await author.plugins!.list(workspaceId)).items.length).toBeGreaterThan(0);
  const change = await client.command("companion.defaults.update", { patch: { defaultWorkspacePolicy: "deny_all" } });
  expect(change.status).toBe("accepted");
  await expect(author.plugins!.list(workspaceId)).rejects.toThrow();
});

it("limits Companion plugin access to the current local workspace, role and live permission", async () => {
  const { host, api, companion, workspaceId } = await fixture({ pluginScripts: reviewRuntime() });
  const author = companion();
  const privateId = "w-companion-test";
  const workspace = host.repo.workspace(workspaceId)!;
  host.repo.write(() => {
    host.repo.saveWorkspace({ ...workspace, id: privateId, role: "companion", path: join(workspace.path, "private") });
  });
  for (const id of [privateId, "companionfs_companion-test"]) {
    await expect(api.list(id)).rejects.toThrow();
    await expect(author.plugins!.list(id)).rejects.toThrow();
  }
  await expect(author.plugins!.list(PLUGIN_HOME)).rejects.toThrow();
  for (const limited of [
    companion({ turnId: "review", memoryReview: true }),
    companion({ turnId: "delegate", role: "delegate" }),
    companion({ turnId: "worker", role: "worker" }),
  ]) {
    await expect(limited.plugins!.tools(workspaceId)).rejects.toThrow();
    await expect(limited.command("plugin.draft.create", { workspaceId, title: "Draft" })).rejects.toThrow();
  }
  for (const reader of [
    companion({ turnId: "triage", grantCap: "readonly_triage" }),
    companion({ turnId: "untrusted", untrustedSource: true }),
    companion({ turnId: "read", readOnly: true }),
    companion({
      turnId: "grant",
      workspaceGrants: [{ scopeKind: "workspace", scopeId: workspaceId, access: "read-only" }],
    }),
  ]) {
    expect((await reader.plugins!.list(workspaceId)).items.some((item) => item.origin === "builtin")).toBe(true);
    await expect(reader.command("plugin.draft.create", { workspaceId, title: "Draft" })).rejects.toThrow();
  }
  const config = host.repo.companion(author.companionId)!;
  const stop = vi.fn();
  const watcher = host.pluginService.watchSource(author.authority, workspaceId, stop);
  host.repo.write(() => host.repo.saveCompanion({ ...config, permissionMode: "read-only" }));
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  watcher.close();
  await expect(author.command("plugin.draft.create", { workspaceId, title: "Draft" })).rejects.toThrow();
  host.repo.write(() => host.repo.saveCompanion({ ...config, status: "paused" }));
  await expect(author.plugins!.list(workspaceId)).rejects.toThrow();
});

it("binds a workspace Agent's plugin access to the dispatching Companion turn", async () => {
  const { host, workspaceId, currentAgent, companion } = await fixture({ pluginScripts: reviewRuntime() });
  const main = companion();
  await host.executors.refresh();
  const receipt = await main.command("agent.create", {
    workspaceId,
    executor: "claude",
    permissionMode: "ask",
    text: "Review changes",
    mentions: [],
    parentId: null,
    model: null,
    effort: null,
  });
  expect(receipt.status).toBe("accepted");
  const child = currentAgent(receipt.result!.agentId!);
  expect((await child.plugins!.capabilities()).entries).toContain("script");
  const created = await child.command("plugin.draft.create", { workspaceId, title: "Private draft" });
  expect(created.status).toBe("accepted");
  const stop = vi.fn();
  const watcher = host.pluginService.watchSource(`agent:${child.agentId}`, workspaceId, stop);
  host.agentAccess.revokeCompanionTurn(main.turnId);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  watcher.close();
  expect((await child.plugins!.capabilities()).entries).toEqual(["builtin"]);
  await expect(child.plugins!.draft(workspaceId, created.result!.draftId!)).rejects.toThrow();
});

it("isolates queued Companion plugin access and restores the user's own drafts on their next turn", async () => {
  const { host, client, agent, currentAgent, adapter, workspaceId, companion } = await fixture({
    pluginScripts: reviewRuntime(),
  });
  const author = await agent("ask");
  const { agentId } = author;
  const active = await adapter.waitForSend(1);
  const draft = await author.command("plugin.draft.create", { workspaceId, title: "Workspace draft" });
  expect(draft.status).toBe("accepted");
  const draftId = draft.result!.draftId!;
  const main = companion({ turnId: "follow-up" });
  const queued = await main.command("agent.send", {
    agentId,
    text: "Check progress",
    mentions: [],
    mode: "queue",
  });
  expect(queued).toMatchObject({ status: "accepted", result: { followUpId: expect.any(String) } });
  expect(host.repo.plugins.record(workspaceId, "queuedSource", queued.result!.followUpId!)?.data).toMatchObject({
    authority: main.authority,
  });
  expect((await author.plugins!.draft(workspaceId, draftId)).draftId).toBe(draftId);
  active.emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(adapter.sessions.at(-1)?.sent.at(-1)?.text).toBe("Check progress"));
  const delegated = currentAgent(agentId);
  expect((await delegated.plugins!.capabilities()).entries).toContain("script");
  await expect(delegated.plugins!.draft(workspaceId, draftId)).rejects.toThrow();
  expect(await delegated.getReceipt!(draft.commandId)).toBeNull();
  adapter.sessions.at(-1)!.emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(host.repo.agent(agentId)?.state).toBe("idle"));
  expect(
    (await client.command("agent.send", { agentId, text: "Resume editing", mentions: [], mode: "queue" })).status,
  ).toBe("accepted");
  expect((await currentAgent(agentId).plugins!.draft(workspaceId, draftId)).draftId).toBe(draftId);
});

it("rechecks browser sessions during a shared plugin capability probe", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const loadPrivatePlugins = vi.fn(async () => {
    await gate;
    return { pluginScripts: reviewRuntime() };
  });
  const { browser, api, host } = await fixture({ loadPrivatePlugins });
  const invalid = `browser:${"0".repeat(64)}`;
  await expect(host.pluginService.capabilities(invalid)).rejects.toMatchObject({ code: "permission_denied" });
  expect(loadPrivatePlugins).not.toHaveBeenCalled();
  const first = browser();
  const second = browser();
  const pending = first.api.capabilities();
  try {
    await vi.waitFor(() => expect(loadPrivatePlugins).toHaveBeenCalledOnce());
    const other = second.api.capabilities();
    const local = api.capabilities();
    expect(first.logout()).toBe(true);
    release();
    await expect(pending).rejects.toMatchObject({ code: "permission_denied" });
    expect((await other).entries).toContain("script");
    expect((await local).entries).toContain("script");
    expect(loadPrivatePlugins).toHaveBeenCalledOnce();
  } finally {
    release();
  }
});

it("qualifies after the first checkpoint while keeping progress, cancellation and receipts available", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const loadPrivatePlugins = vi.fn(async () => {
    await gate;
    return { pluginScripts: reviewRuntime() };
  });
  const f = await fixture({ loadPrivatePlugins });
  const { client, workspaceId, api } = f;
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "First" })).result!.draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, reviewSource("First"));
  expect(loadPrivatePlugins).not.toHaveBeenCalled();
  const args = { workspaceId, draftId, baseRevision: 0, files: [{ path: "plugin.tsx", blobId }], deletes: [] };
  const receipt = await client.command("plugin.draft.checkpoint", args);
  expect(receipt.status).toBe("accepted");
  await vi.waitFor(() => expect(loadPrivatePlugins).toHaveBeenCalledTimes(1));
  expect((await api.draft(workspaceId, draftId)).status).toBe("checking");
  expect((await client.command("plugin.draft.cancel", { workspaceId, draftId, revision: 1 })).status).toBe("accepted");
  release();
  await f.host.pluginService.prepareRuntime();
  expect((await api.draft(workspaceId, draftId)).status).toBe("cancelled");
  await f.restart();
  expect(await client.command("plugin.draft.checkpoint", args, receipt.commandId)).toEqual(receipt);
  expect(loadPrivatePlugins).toHaveBeenCalledTimes(1);
});

it("applies a failed cold probe only to the latest checkpoint and keeps its source", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const loadPrivatePlugins = vi.fn(async () => {
    await gate;
    return undefined;
  });
  const { client, api, workspaceId } = await fixture({ loadPrivatePlugins });
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Edit" })).result!.draftId!;
  const save = async (baseRevision: number) => {
    const { blobId } = await api.upload(workspaceId, draftId, reviewSource(`Source ${baseRevision}`));
    const files = [{ path: "plugin.tsx", blobId }];
    const result = await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision,
      files,
      deletes: [],
    });
    expect(result.status).toBe("accepted");
    return files;
  };
  await save(0);
  await vi.waitFor(() => expect(loadPrivatePlugins).toHaveBeenCalledTimes(1));
  const files = await save(1);
  release();
  const expectUnavailable = (revision: number, saved: typeof files) =>
    vi.waitFor(async () => {
      expect(await api.draft(workspaceId, draftId)).toMatchObject({
        revision,
        files: saved,
        status: "failed",
        diagnostic: { code: "isolation_unavailable", retry: "refresh" },
      });
    });
  await expectUnavailable(2, files);
  // A new checkpoint during cooldown still needs the probe to succeed before building.
  await expectUnavailable(3, await save(2));
  expect((await api.capabilities()).entries).toEqual(["builtin"]);
  expect(loadPrivatePlugins).toHaveBeenCalledTimes(1);
});

it("retries a failed private probe on demand after cooldown and shares the retry", async () => {
  let now = Date.now();
  const loadPrivatePlugins = vi
    .fn<NonNullable<HostOptions["loadPrivatePlugins"]>>()
    .mockRejectedValueOnce(new Error("probe failed"))
    .mockResolvedValueOnce(undefined)
    .mockResolvedValue({ pluginScripts: reviewRuntime() });
  const { api, host } = await fixture({ loadPrivatePlugins, runtime: { now: () => now } });
  expect((await api.capabilities()).entries).toEqual(["builtin"]);
  now += 29_999;
  expect((await api.capabilities()).entries).toEqual(["builtin"]);
  expect(loadPrivatePlugins).toHaveBeenCalledOnce();
  now++;
  expect((await api.capabilities()).entries).toEqual(["builtin"]);
  expect((await api.capabilities()).entries).toEqual(["builtin"]);
  expect(loadPrivatePlugins).toHaveBeenCalledTimes(2);
  now += 30_000;
  const shared = host.pluginService.prepareRuntime();
  expect(shared).toBeDefined();
  expect(host.pluginService.prepareRuntime()).toBe(shared);
  await shared;
  now += 30_000;
  expect((await api.capabilities()).entries).toContain("script");
  expect(loadPrivatePlugins).toHaveBeenCalledTimes(3);
});

it("allows a fresh Host to probe immediately and discards late qualification", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const loadPrivatePlugins = vi
    .fn(async (_signal: AbortSignal) => {
      await gate;
      return { pluginScripts: reviewRuntime() };
    })
    .mockRejectedValueOnce(new Error("probe failed"));
  const f = await fixture({ loadPrivatePlugins });
  expect((await f.api.capabilities()).entries).toEqual(["builtin"]);
  expect((await f.api.capabilities()).entries).toEqual(["builtin"]);
  expect(loadPrivatePlugins).toHaveBeenCalledTimes(1);
  await f.restart();
  const closed = f.host.pluginService;
  const probe = closed.prepareRuntime();
  await f.restart();
  expect(loadPrivatePlugins.mock.calls[1]?.[0].aborted).toBe(true);
  release();
  await probe;
  expect(closed.support().entries).toEqual(["builtin"]);
  expect((await f.api.capabilities()).entries).toContain("script");
});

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

it("offers automation controls only when bounded values satisfy the action", () => {
  const input = {
    kind: "object",
    properties: {
      staged: { kind: "boolean" },
      limit: { kind: "number", min: 1.2 },
      area: { kind: "enum", values: ["custom", "unstaged"] },
      note: { kind: "optional", inner: { kind: "string" } },
    },
  } satisfies PluginValueSchema;
  expect(pluginAutomationControls(input)?.defaults).toEqual({
    staged: false,
    limit: 2,
    area: "unstaged",
  });
  expect(pluginAutomationControls({ kind: "string" })).toBeUndefined();
  expect(
    pluginAutomationControls({ kind: "object", properties: { ...input.properties, note: { kind: "string" } } }),
  ).toBeUndefined();
});

it("projects automation only in local workspace details and keeps paused approvals revocable", async () => {
  const { f, client, api, workspaceId, author, approve, review, list } = await scheduledAction();
  const browser = f.browser();
  const installationId = builtinRankingId;
  const details = () => api.details(workspaceId, installationId);
  const initial = await details();
  expect(initial.automation).toEqual({ actionIds: ["open", "count"], scheduleSuccess: true, turnEnd: true });
  expect(f.host.pluginService.details("local-operator", workspaceId, installationId).automation).toBeUndefined();
  expect((await api.details(PLUGIN_HOME, installationId)).automation).toBeUndefined();
  expect((await browser.api.details(workspaceId, installationId)).automation).toBeUndefined();
  await expect(author.plugins!.details(workspaceId, installationId)).rejects.toThrow();

  const approved = await approve(await review());
  expect(approved.status).toBe("accepted");
  const change = { type: "plugin.installation.changed", workspaceId, resourceId: installationId };
  expect((await api.changes(workspaceId, initial.seq)).events).toMatchObject([
    { ...change, commandId: approved.commandId, revision: 1, status: "active" },
  ]);
  expect((await browser.api.changes(workspaceId, initial.seq)).events).toEqual([]);
  expect((await author.plugins!.changes(workspaceId, initial.seq)).events).toEqual([]);
  expect((await api.changes(PLUGIN_HOME, initial.seq)).events).toEqual([]);

  const safe = (enabled: boolean, expectedRevision: number) =>
    client.command("plugin.safeMode", { workspaceId, enabled, expectedRevision });
  expect((await safe(true, 0)).status).toBe("accepted");
  expect((await details()).automation).toEqual({ actionIds: [], scheduleSuccess: true, turnEnd: true });
  await expect(review()).rejects.toThrow();
  expect((await safe(false, 1)).status).toBe("accepted");
  expect((await client.command("plugin.disable", { workspaceId, installationId, expectedGeneration: 1 })).status).toBe(
    "accepted",
  );
  const paused = await details();
  expect(paused.automation?.actionIds).toEqual([]);
  expect(await list()).toMatchObject([{ status: "paused" }]);
  const revoked = await client.command("plugin.automation.revoke", {
    workspaceId,
    authorizationId: approved.result!.authorizationId!,
  });
  expect(revoked.status).toBe("accepted");
  expect((await api.changes(workspaceId, paused.seq)).events).toMatchObject([
    { ...change, commandId: revoked.commandId, revision: 2, status: "disabled" },
  ]);
  expect((await details()).automation).toBeUndefined();
  expect(await list()).toEqual([]);
});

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

it("protects import tickets from a different session, workspace and digest without evicting live reviews", async () => {
  const { workspaceId, browser } = await fixture();
  const { pluginSingleSource } = await import("@ramulus/core");
  const raw = JSON.stringify(await pluginSingleSource("keep.ts", "export const n = 1;", async (s) => digestOf(s)));
  const owner = browser();
  const other = browser();
  const prepare = () => owner.api.prepareSource(workspaceId, raw);
  const { sourceDigest, handle } = await prepare();
  const request = { workspaceId, sourceDigest, handle };
  await Promise.all([prepare(), prepare(), prepare()]);
  await other.api.releaseSource(workspaceId, request);
  await owner.api.releaseSource(workspaceId, { handle, sourceDigest: "f".repeat(64) });
  await expect(prepare()).rejects.toMatchObject({ code: "quota_exceeded" });
  expect((await other.client.command("plugin.draft.import", request)).error?.code).toBe("consent_expired");
  expect((await owner.client.command("plugin.draft.import", { ...request, workspaceId: "another" })).status).toBe(
    "rejected",
  );
  expect(
    (await owner.client.command("plugin.draft.import", { ...request, sourceDigest: "f".repeat(64) })).error?.code,
  ).toBe("consent_expired");
  await expect(prepare()).rejects.toMatchObject({ code: "quota_exceeded" });
  expect((await owner.client.command("plugin.draft.import", request)).status).toBe("accepted");
  expect((await prepare()).handle).not.toBe(handle);
  owner.logout();
  other.logout();
});

it("keeps a rolled-back import available even if another session later uses the command ID", async () => {
  const { workspaceId, host, api, client, browser } = await fixture();
  const { pluginSingleSource } = await import("@ramulus/core");
  const { executeCommand } = await import("../commands.ts");
  const raw = JSON.stringify(await pluginSingleSource("recover.ts", "export const n = 2;", async (s) => digestOf(s)));
  for (const retry of [true, false]) {
    const commandId = retry ? "rolled-back-import-retry" : "rolled-back-import-reuse";
    const { sourceDigest, handle } = await api.prepareSource(workspaceId, raw);
    const request = { workspaceId, sourceDigest, handle };
    const broken = vi.spyOn(host.repo, "saveReceipt").mockImplementationOnce(() => {
      throw Error("abort import");
    });
    try {
      await expect(executeCommand(host, { type: "plugin.draft.import", commandId, ...request })).rejects.toThrow(
        "abort import",
      );
    } finally {
      broken.mockRestore();
    }
    expect(host.repo.receiptBinding(commandId)).toBeNull();
    expect(host.repo.receipt(commandId)).toBeNull();
    await api.releaseSource(workspaceId, request);
    if (!retry) {
      const other = browser();
      expect((await other.client.command("plugin.draft.import", request, commandId)).error?.code).toBe(
        "consent_expired",
      );
      other.logout();
    }
    const accepted = await client.command("plugin.draft.import", request, retry ? commandId : undefined);
    expect(accepted.status).toBe("accepted");
    expect(await client.command("plugin.draft.import", request, accepted.commandId)).toEqual(accepted);
    expect((await client.command("plugin.draft.import", request)).error?.code).toBe("consent_expired");
  }
  expect((await api.drafts(workspaceId)).items).toHaveLength(2);
});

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
  const { workspaceId, api, client, agent, host } = await fixture({ pluginScripts: reviewRuntime() });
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
  const second = await change(1);
  const review = { workspaceId, digest: second, expectedGeneration: 1 };
  const propose = async () =>
    (await owner.command("plugin.propose", { ...scope, digest: second, revision: 2, requestedActions: ["open"] }))
      .result!.proposalId!;
  const prepared = await client.command("plugin.prepare", { ...review, proposalId: await propose() });
  const operationId = prepared.result!.operationId!;
  const proposalId = await propose();
  const pin = (pinned: boolean) =>
    client.command("plugin.pin", { workspaceId: PLUGIN_HOME, installationId: draftId, expectedGeneration: 1, pinned });
  expect((await pin(true)).result?.generation).toBe("1");
  expect((await install(second, 2, 1)).error?.code).toBe("generation_conflict");
  expect((await pin(false)).result?.generation).toBe("1");
  expect((await api.activity(workspaceId, owner.agentId)).proposal).toBeNull();
  expect((await client.command("plugin.prepare", { ...review, proposalId })).error?.code).toBe("consent_expired");
  expect((await client.command("plugin.activate", { ...review, operationId })).error?.code).toBe("consent_expired");
  expect((await install(second, 2, 1)).status).toBe("accepted");
  const details = await api.details(workspaceId, draftId);
  expect(details.agents[0]?.id).toBe(owner.agentId);
  expect(details.history).toMatchObject([{ generation: 1, digest: first, draftRevision: 1 }]);
  const secondSource = (await api.draft(workspaceId, draftId)).sourceDigest!;
  expect(details.authoring).toEqual({
    draftId,
    agentId: owner.agentId,
    latestRevision: 2,
    installed: { revision: 2, sourceDigest: secondSource },
  });
  await expect(owner.plugins!.details(workspaceId, draftId)).rejects.toThrow();
  const undo = { ...identity, expectedGeneration: 2, generation: 1, digest: first };
  expect((await pin(true)).error?.code).toBe("generation_conflict");
  expect((await client.command("plugin.rollback", { ...undo, digest: second })).status).toBe("rejected");
  expect((await client.command("plugin.rollback", undo)).status).toBe("accepted");
  expect((await client.command("plugin.rollback", undo)).status).toBe("rejected");
  const restored = await api.details(workspaceId, draftId);
  const firstSource = sourceDigest((await api.revision(workspaceId, draftId, 1)).files);
  expect(restored.installation.digest).toBe(first);
  expect((await api.conversationDrafts(workspaceId, owner.agentId)).items[0]?.revision).toBe(2);
  expect(restored.authoring).toMatchObject({
    latestRevision: 2,
    installed: { revision: 1, sourceDigest: firstSource },
  });
  const installed = { expectedGeneration: 3, digest: first, sourceDigest: firstSource };
  const fork = { ...scope, revision: 1, title: "From restored", installed };
  const record = host.repo.plugins.record(workspaceId, "revision", `${draftId}.1`)!;
  host.repo.write(() =>
    host.repo.plugins.saveRecord({ ...record, data: { ...(record.data as PluginDraft), files: [null] } }),
  );
  try {
    const damaged = await api.details(workspaceId, draftId);
    expect(damaged.installation.digest).toBe(first);
    expect(damaged.authoring?.latestRevision).toBe(2);
    expect(damaged.authoring?.installed).toBeUndefined();
    expect((await client.command("plugin.draft.fork", fork)).error?.code).toBe("not_found");
    await expect(api.revision(workspaceId, draftId, 1)).rejects.toThrow();
  } finally {
    host.repo.write(() => host.repo.plugins.saveRecord(record));
  }
  expect((await owner.command("plugin.draft.fork", fork)).status).toBe("rejected");
  expect((await client.command("plugin.draft.fork", { ...fork, revision: 2 })).error?.code).toBe("digest_mismatch");
  expect(
    (await client.command("plugin.draft.fork", { ...fork, installed: { ...installed, sourceDigest: secondSource } }))
      .error?.code,
  ).toBe("digest_mismatch");
  expect(
    (await client.command("plugin.draft.fork", { ...fork, installed: { ...installed, digest: second } })).error?.code,
  ).toBe("generation_conflict");
  const copied = await client.command("plugin.draft.fork", fork);
  expect(copied.result).toMatchObject({ revision: "1", sourceDigest: firstSource });
  const copyId = copied.result!.draftId!;
  expect(copyId).not.toBe(draftId);
  expect((await api.revision(workspaceId, copyId, 1, "plugin.tsx")).source).toBe(reviewSource("Tests", 1));
  expect((await api.draft(workspaceId, draftId)).sourceDigest).toBe(secondSource);
  await expect(owner.plugins!.draft(workspaceId, copyId)).rejects.toThrow();
  expect(await client.command("plugin.draft.fork", fork, copied.commandId)).toEqual(copied);
  await client.command("plugin.permission.revoke", { ...identity, expectedGeneration: 3, agentId: owner.agentId });
  expect((await client.command("plugin.draft.fork", fork)).error?.code).toBe("generation_conflict");
  expect((await owner.plugins!.list(workspaceId)).items.map((i) => i.installationId)).not.toContain(draftId);
  await expect(owner.plugins!.describe(workspaceId, draftId, "open")).rejects.toThrow();
  expect((await api.details(workspaceId, draftId)).agents).toEqual([]);
  expect(
    (await client.command("plugin.uninstall", { ...identity, expectedGeneration: 4, deleteData: true })).status,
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
      (await client.command("plugin.uninstall", { ...scope, expectedGeneration: 1, deleteData: false })).status,
    ).toBe("accepted");
    await restart(() => copyFileSync(backup, original));
    expect((await client.command("plugin.activate", stale)).status).toBe("rejected");
    expect(await activity()).toMatchObject({ installation: null, proposal: null });
    expect((await client.command("plugin.invoke", invoke)).status).toBe("rejected");
    const fresh = await prepare(2);
    expect((await client.command("plugin.activate", fresh)).result?.generation).toBe("3");
    await restart();
    expect(await view()).toMatchObject({
      installation: { generation: 3, status: "active" },
      agents: [],
      history: [],
      recent: [],
    });
    expect((await view()).installation.pinned).toBeFalsy();
    expect(
      (await client.command("plugin.uninstall", { ...scope, expectedGeneration: 3, deleteData: true })).status,
    ).toBe("accepted");
    await restart(() => copyFileSync(backup, original));
    expect((await client.command("plugin.activate", await prepare(4))).result?.generation).toBe("5");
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
    resolve: (id) => ({
      id,
      kind: id.startsWith("browser:") ? "operator" : "agent",
      channel: id.startsWith("browser:") ? "web" : "cli",
      session: id,
      readOnly: false,
    }),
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

it("preserves view preferences across restart and enforces a persistent Host safe mode without disabling core", async () => {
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

it("keeps the originating workspace sample through a failed edit elsewhere and retires only that card", async () => {
  const { workspaceId, client, api } = await fixture({ pluginScripts: reviewRuntime() });
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Ranking" })).result!.draftId!;
  const save = async (scope: string, baseRevision: number, source: string) => {
    const { blobId } = await api.upload(scope, draftId, source);
    const files = [{ path: "plugin.tsx", blobId }];
    const saved = await client.command("plugin.draft.checkpoint", {
      workspaceId: scope,
      draftId,
      baseRevision,
      files,
      deletes: [],
    });
    expect(saved.status).toBe("accepted");
  };
  const activity = (scope: string) => api.draftActivity(scope, draftId);
  await save(workspaceId, 0, reviewSource("Tests"));
  await waitForBuild(async () => expect((await activity(workspaceId)).draft?.status).toBe("ready"));
  const first = (await activity(workspaceId)).run!;
  const comparison = await client.command("plugin.preview.start", {
    workspaceId,
    draftId,
    revision: 1,
    mode: "sample",
  });
  const otherId = comparison.result!.runId!;
  await waitForBuild(async () => expect((await api.run(workspaceId, otherId)).frame).toBeDefined());

  await save(PLUGIN_HOME, 1, "{");
  await waitForBuild(async () => expect((await activity(PLUGIN_HOME)).draft?.status).toBe("failed"));
  expect(JSON.stringify(await activity(PLUGIN_HOME))).not.toContain(first.runId);
  await expect(api.run(PLUGIN_HOME, first.runId)).rejects.toThrow();
  const prior = await activity(workspaceId);
  expect(prior.draft).toMatchObject({ revision: 2, previewRevision: 1, runId: first.runId });
  expect(prior.run?.frame).toEqual(first.frame);
  const toggle = (run: PluginRun) => {
    const frame = run.frame!;
    const node = frame.root.kind === "panel" && frame.root.children[0];
    if (!node || node.kind !== "toggle") throw Error("missing_toggle");
    return { instance: run.runId, generation: frame.generation, revision: frame.revision, event: node.event };
  };
  expect((await client.command("plugin.input", { workspaceId, ...toggle(first), value: true })).status).toBe(
    "accepted",
  );
  await waitForBuild(async () => expect((await activity(workspaceId)).run?.frame?.revision).toBe(2));
  const current = (await activity(workspaceId)).run!;
  await save(PLUGIN_HOME, 2, reviewSource("Tests", 2));
  await waitForBuild(async () => expect((await activity(PLUGIN_HOME)).draft?.previewRevision).toBe(3));
  const replacement = (await activity(PLUGIN_HOME)).run!;
  const root = replacement.frame!.root;
  expect(root.kind === "panel" && root.children[0]).toMatchObject({ kind: "toggle", checked: false });
  const input = { workspaceId: PLUGIN_HOME, ...toggle(replacement), value: true };
  expect((await client.command("plugin.input", input)).status).toBe("accepted");
  await waitForBuild(async () => expect((await activity(PLUGIN_HOME)).run?.frame?.revision).toBe(2));
  const updated = (await activity(PLUGIN_HOME)).run!.frame!.root;
  expect(updated.kind === "panel" && updated.children[0]).toMatchObject({ kind: "toggle", checked: true });
  expect((await client.command("plugin.input", input)).error?.code).toBe("stale_frame");
  expect(JSON.stringify(await activity(workspaceId))).not.toContain(replacement.runId);
  expect((await client.command("plugin.input", { workspaceId, ...toggle(current), value: false })).error?.code).toBe(
    "stale_frame",
  );
  expect((await api.run(workspaceId, otherId)).frame).toBeDefined();
}, 45000);

it("keeps a private text draft from another workspace only after its own default sample", async () => {
  const { workspaceId, client, api } = await fixture({
    pluginScripts: {
      runtime: "quickjs-wasm-v1",
      async execute({ input }) {
        return { kind: "result", value: input };
      },
    },
  });
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Echo" })).result!.draftId!;
  const { blobId } = await api.upload(
    workspaceId,
    draftId,
    `import { defineAction, schema } from "ramulus";
export const meta = {title:"Echo",uses:[]};
export const echo = defineAction({id:"echo",uses:[],input:schema.string(),output:schema.string(),run(_ctx,text){return text}});`,
  );
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "echo.ts", blobId }],
    deletes: [],
  });
  await waitForBuild(async () => expect((await api.draft(workspaceId, draftId)).status).toBe("ready"));
  const original = await api.draftActivity(workspaceId, draftId);
  const local = await api.draftActivity(PLUGIN_HOME, draftId);
  expect(local.run).toBeNull();
  expect(local.draft?.quickKeep).toBe(true);
  expect(local.draft?.runId).toBeUndefined();
  const scope = { workspaceId: PLUGIN_HOME, draftId, revision: 1 };
  const keep = (runId: string) =>
    client.command("plugin.keep", { ...scope, digest: local.draft!.previewDigest!, actionId: "echo", runId });
  expect((await keep(original.run!.runId)).status).toBe("rejected");
  const sample = async (options: { input?: string; actionId?: string } = {}) => {
    const accepted = await client.command("plugin.preview.start", { ...scope, mode: "sample", ...options });
    expect(accepted.status).toBe("accepted");
    const runId = accepted.result!.runId!;
    await waitForBuild(async () => expect((await api.run(PLUGIN_HOME, runId)).status).toBe("succeeded"));
    return runId;
  };
  // An explicit comparison remains a comparison even with identical input.
  expect((await keep(await sample({ input: String(original.run!.sampleInput) }))).status).toBe("rejected");
  expect((await keep(await sample({ actionId: "echo" }))).status).toBe("rejected");
  const stopped = await sample();
  expect((await client.command("plugin.preview.stop", { workspaceId: PLUGIN_HOME, runId: stopped })).status).toBe(
    "accepted",
  );
  expect((await keep(stopped)).status).toBe("rejected");
  const runId = await sample();
  expect((await api.draft(workspaceId, draftId)).runId).toBe(original.run!.runId);
  expect((await api.draft(PLUGIN_HOME, draftId)).runId).toBeUndefined();
  expect((await keep(runId)).status).toBe("accepted");
  expect((await keep(runId)).status).toBe("rejected");
  expect((await api.draftActivity(workspaceId, draftId)).installation?.installationId).toBe(draftId);
}, 45000);

it("retains only the originating workspace sample receipt on cancellation and interrupted rebuild", async () => {
  let blocked: AbortSignal | undefined;
  let pause = false;
  const f = await fixture({
    pluginScripts: {
      runtime: "quickjs-wasm-v1",
      async execute({ input, signal }) {
        if (pause) {
          blocked = signal;
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          signal.throwIfAborted();
        }
        return { kind: "result", value: input };
      },
    },
  });
  const { workspaceId, client, api } = f;
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Echo" })).result!.draftId!;
  const source = `import { defineAction, schema } from "ramulus";
export const meta = {title:"Echo",uses:[]};
export const echo = defineAction({id:"echo",uses:[],input:schema.string(),output:schema.string(),run(_ctx,text){return text}});`;
  const { blobId } = await api.upload(workspaceId, draftId, source);
  const scope = { workspaceId: PLUGIN_HOME, draftId };
  const checkpoint = { draftId, files: [{ path: "echo.ts", blobId }], deletes: [] };
  const activity = () => api.draftActivity(workspaceId, draftId);
  await client.command("plugin.draft.checkpoint", { workspaceId, ...checkpoint, baseRevision: 0 });
  await waitForBuild(async () => expect((await activity()).draft?.status).toBe("ready"));
  const first = (await activity()).run!;
  pause = true;
  await client.command("plugin.draft.checkpoint", { ...checkpoint, workspaceId: PLUGIN_HOME, baseRevision: 1 });
  await waitForBuild(async () => expect(blocked?.aborted).toBe(false));
  expect((await activity()).run?.result).toEqual(first.result);
  expect((await client.command("plugin.draft.cancel", { ...scope, revision: 2 })).status).toBe("accepted");
  expect(blocked?.aborted).toBe(true);
  expect((await activity()).draft).toMatchObject({ status: "cancelled", runId: first.runId });
  expect((await client.command("plugin.draft.retry", { ...scope, revision: 2 })).status).toBe("accepted");
  await waitForBuild(async () => expect(blocked?.aborted).toBe(false));
  await f.restart();
  expect(blocked?.aborted).toBe(true);
  const now = Date.now() + 60 * 86400_000;
  f.host.repo.write(() => f.host.repo.plugins.collectRuns(now, now - 30 * 86400_000, new Set()));
  expect(await activity()).toMatchObject({
    draft: { revision: 2, status: "interrupted", previewRevision: 1, runId: first.runId },
    run: { runId: first.runId, diagnostic: { code: "stale_frame" } },
  });
  expect(JSON.stringify(await api.draftActivity(PLUGIN_HOME, draftId))).not.toContain(first.runId);
  const resume = { draftId, revision: 1, mode: "sample" as const, resumeRunId: first.runId };
  expect((await client.command("plugin.preview.start", { ...resume, workspaceId: PLUGIN_HOME })).status).toBe(
    "rejected",
  );
  pause = false;
  const fresh = await client.command("plugin.preview.start", { ...resume, workspaceId });
  expect(fresh.status).toBe("accepted");
  await waitForBuild(async () => expect((await activity()).run?.result).toEqual(first.result));
  expect((await activity()).draft?.runId).toBe(fresh.result!.runId);
  expect((await api.draft(PLUGIN_HOME, draftId)).runId).toBeUndefined();
}, 45000);

async function installWorkbenchExtension(
  { client, api, workspaceId }: Awaited<ReturnType<typeof fixture>>,
  source: string,
) {
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Studio" })).result!.draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, source);
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.tsx", blobId }],
    deletes: [],
  });
  await vi.waitFor(async () => expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "ready" }), {
    timeout: 30000,
  });
  const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
  const proposal = await client.command("plugin.propose", {
    workspaceId,
    draftId,
    digest,
    revision: 1,
    requestedActions: ["open"],
  });
  const approval = { workspaceId, digest, expectedGeneration: 0 };
  const prepare = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
  const activated = await client.command("plugin.activate", { ...approval, operationId: prepare.result!.operationId! });
  expect(activated.status).toBe("accepted");
  return draftId;
}

it("projects workbench extensions only for the opted-in operator and withdraws them on disable", async () => {
  const project = await fixture({ pluginScripts: reviewRuntime() });
  const { workspaceId, client, api, rawPluginRead } = project;
  const theme = { light: { base: "#fafafa", accent: "#215d4e" }, dark: { base: "#17221f", accent: "#7dd3bb" } };
  const provider = { protocol: "openai", baseUrl: "https://models.example.com/v1" };
  const source = reviewSource("Tests").replace(
    'title:"Ranking"',
    `title:"Studio",tab:true,theme:${JSON.stringify(theme)},provider:${JSON.stringify(provider)}`,
  );
  const draftId = await installWorkbenchExtension(project, source);
  const installed = async () => (await api.list(workspaceId)).items.find((item) => item.installationId === draftId);
  const projected = { tab: true, view: "open", theme, provider, installedGeneration: 1 };
  expect(await installed()).toMatchObject(projected);
  expect((await api.details(workspaceId, draftId)).installation).toMatchObject(projected);
  const legacy = await rawPluginRead(`${Routes.pluginInstallations}?workspaceId=${workspaceId}`);
  expect(await legacy.text()).not.toContain("models.example.com");
  await client.command("plugin.disable", { workspaceId, installationId: draftId, expectedGeneration: 1 });
  const disabled = await installed();
  expect(disabled?.status).toBe("disabled");
  for (const field of ["theme", "tab", "provider"]) expect(disabled).not.toHaveProperty(field);
}, 45000);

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
  const { host, workspaceId, rawPluginRead: rawRead } = await fixture();
  const features = host.snapshot().host.compatibility?.features;
  expect(features).toContain("plugins-v1");
  expect(features).not.toContain("plugin-script-loader-v1");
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
  expect((await api.details(workspaceId, draftId)).authoring).toBeUndefined();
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

const countRuntime = (): PluginScriptRuntime => ({
  runtime: "quickjs-wasm-v1",
  execute: async () => ({ kind: "result", value: 1 }),
});

async function installedScriptFixture(
  conversation: boolean | "delegated" = false,
  loadPrivatePlugins?: HostOptions["loadPrivatePlugins"],
) {
  const f = await fixture(loadPrivatePlugins ? { loadPrivatePlugins } : { pluginScripts: countRuntime() });
  const { client, api, workspaceId } = f;
  const parent = conversation === "delegated" ? await f.agent("ask") : undefined;
  if (parent) await f.adapter.waitForSend(1);
  const agent = conversation ? await f.agent("ask") : undefined;
  const author = agent ?? client;
  if (parent && agent) {
    const turn = await f.adapter.waitForSend(2);
    const send = await parent.command("agent.send", {
      agentId: agent.agentId,
      mode: "queue",
      text: "Build the plugin",
      mentions: [],
    });
    expect(send.status).toBe("accepted");
    turn.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(turn.sent).toHaveLength(2), { timeout: 5000 });
  }
  const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Saved review" })).result!
    .draftId!;
  const source =
    'import {defineAction,schema} from "ramulus"; export const meta={title:"Saved review",uses:[]}; export const count=defineAction({id:"count",uses:[],input:schema.object({}),output:schema.integer(),run(){return 1}});';
  const { blobId } = await author.plugins!.upload(workspaceId, draftId, source);
  const guideBlob = (
    await author.plugins!.upload(
      workspaceId,
      draftId,
      "# Saved review\nUse count with an empty object after checking the generation.",
    )
  ).blobId;
  await author.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [
      { path: "plugin.ts", blobId },
      { path: "SKILL.md", blobId: guideBlob },
    ],
    deletes: [],
  });
  await vi.waitFor(async () => expect((await api.draft(workspaceId, draftId)).status).toBe("ready"), {
    timeout: 15000,
  });
  const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
  const approve = async (expectedGeneration: number, restore = false) => {
    const scope = { workspaceId, digest, expectedGeneration };
    const proposal = await author.command("plugin.propose", {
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

it("shares a named tool with one Companion across turns and withdraws it on revocation", async () => {
  const { api, client, workspaceId, installationId, companion, host } = await installedScriptFixture();
  const main = companion();
  const peer = companion({ companionId: "companion-peer", turnId: "peer" });
  const details = () => api.describe(workspaceId, installationId, "count");
  const { installation, toolAccess } = await details();
  expect(toolAccess?.eligible).toContain(main.companionId);
  const grant = {
    workspaceId,
    installationId,
    actionId: "count",
    agentId: main.companionId,
    expectedGeneration: installation.generation,
    digest: installation.digest,
    enabled: true,
    binding: toolAccess!.binding,
  };
  const visible = async (actor: typeof main) =>
    (await actor.plugins!.tools(workspaceId)).some((tool) => tool.installationId === installationId);
  expect(await visible(main)).toBe(false);
  await expect(main.command("plugin.tool.access", grant)).rejects.toThrow();
  expect((await client.command("plugin.tool.access", grant)).status).toBe("accepted");
  expect(await visible(main)).toBe(true);
  expect(await visible(peer)).toBe(false);
  host.agentAccess.revokeCompanionTurn(main.turnId);
  const next = companion({ turnId: "next" });
  expect(await visible(next)).toBe(true);
  const invoke = {
    workspaceId,
    installationId,
    actionId: "count",
    generation: installation.generation,
    input: {},
    resourceRefs: [],
  };
  const call = await next.command("plugin.invoke", invoke);
  expect(call.status).toBe("accepted");
  await vi.waitFor(async () => expect((await next.plugins!.run(workspaceId, call.result!.runId!)).result).toBe(1));
  expect(
    (
      await client.command("plugin.tool.access", {
        ...grant,
        enabled: false,
        binding: (await details()).toolAccess!.binding,
      })
    ).status,
  ).toBe("accepted");
  expect(await visible(next)).toBe(false);
  expect((await next.command("plugin.invoke", invoke)).status).toBe("rejected");
}, 30000);

it("warms a shared action after restart without requiring an operator catalog read", async () => {
  const load = vi.fn(async () => ({ pluginScripts: countRuntime() }));
  const f = await installedScriptFixture(false, load);
  const { client, workspaceId, installationId, adapter } = f;
  const { agentId } = await f.agent("ask");
  const session = await adapter.waitForSend(1);
  session.emit({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(f.host.runtime.isActive(agentId)).toBe(false));
  const action = await f.api.describe(workspaceId, installationId, "count");
  const grant = await client.command("plugin.tool.access", {
    workspaceId,
    installationId,
    actionId: "count",
    agentId,
    enabled: true,
    expectedGeneration: action.installation.generation,
    digest: action.installation.digest,
    binding: action.toolAccess!.binding,
  });
  expect(grant.status).toBe("accepted");
  await f.restart();
  load.mockClear();
  await f.agent("ask");
  await adapter.waitForSend(2);
  expect(load).not.toHaveBeenCalled();
  expect(
    (await client.command("agent.send", { agentId, text: "Use a plugin", mode: "queue", mentions: [] })).status,
  ).toBe("accepted");
  await adapter.waitForSend(3);
  await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
  expect(f.host.pluginService.agentTools(`agent:${agentId}`, workspaceId, false)).toContainEqual(
    expect.objectContaining({ installationId, actionId: "count" }),
  );
}, 30000);

it("reads an installed action guide without exposing plugin source", async () => {
  const { api, workspaceId, installationId: draftId } = await installedScriptFixture();
  const guide = await api.guide(workspaceId, draftId, "count", 1);
  expect(guide).toMatchObject({
    workspaceId,
    installationId: draftId,
    actionId: "count",
    generation: 1,
    trust: "untrusted",
    markdown: expect.stringContaining("Saved review"),
  });
  expect(JSON.stringify(guide)).not.toContain("plugin.ts");
  await expect(api.guide(workspaceId, draftId, "count", 2)).rejects.toThrow();
});

it("resumes draft compilation on the same Host after leaving safe mode", async () => {
  const { client, api, workspaceId, installationId: draftId } = await installedScriptFixture();
  for (const enabled of [true, false]) {
    const result = await client.command("plugin.safeMode", {
      workspaceId: enabled ? workspaceId : PLUGIN_HOME,
      enabled,
      expectedRevision: enabled ? 0 : 1,
    });
    expect(result.status).toBe("accepted");
  }
  const source =
    'import {defineAction,schema} from "ramulus"; export const meta={title:"Resumed",uses:[]}; export const count=defineAction({id:"count",uses:[],input:schema.object({}),output:schema.integer(),run(){return 2}});';
  const { blobId } = await api.upload(PLUGIN_HOME, draftId, source);
  const checkpoint = await client.command("plugin.draft.checkpoint", {
    workspaceId: PLUGIN_HOME,
    draftId,
    baseRevision: 1,
    files: [{ path: "plugin.ts", blobId }],
    deletes: [],
  });
  expect(checkpoint.status).toBe("accepted");
  await vi.waitFor(
    async () => expect(await api.draft(workspaceId, draftId)).toMatchObject({ revision: 2, status: "ready" }),
    { timeout: 15000 },
  );
}, 30000);

it("shares one Host installation across projects while keeping runs, grants and real data scoped", async () => {
  const { client, api, host, workspaceId, installationId, git, agent, restart } = await installedScriptFixture();
  const path = join(dirname(git), "second");
  mkdirSync(path);
  const other = (await client.command("workspace.add", { projectId: null, path, name: "other" })).result!.workspaceId!;
  expect(other).not.toBe(workspaceId);
  const get = async (workspace: string) =>
    (await api.list(workspace)).items.find((i) => i.installationId === installationId);
  for (const workspace of [workspaceId, other, PLUGIN_HOME]) {
    expect(await get(workspace)).toMatchObject({ workspaceId: workspace, generation: 1, status: "active" });
    expect((await api.drafts(workspace)).items.map((item) => item.draftId)).toEqual([installationId]);
  }
  expect((await api.draft(other, installationId)).runId).toBeUndefined();
  expect(host.repo.plugins.records("installation").filter((r) => r.id === installationId)).toHaveLength(1);
  const args = { workspaceId: other, installationId, generation: 1, actionId: "count", input: {}, resourceRefs: [] };
  const invoked = await client.command("plugin.invoke", args);
  expect(invoked.status).toBe("accepted");
  const run = invoked.result!.runId!;
  await vi.waitFor(async () => expect((await api.run(other, run)).status).toBe("succeeded"));
  await expect(api.run(workspaceId, run)).rejects.toThrow();
  expect((await client.command("plugin.invoke", { ...args, workspaceId: PLUGIN_HOME })).status).toBe("rejected");
  const caller = await agent("ask");
  await expect(caller.plugins!.list(PLUGIN_HOME)).rejects.toThrow();
  const shared = async () =>
    (await caller.plugins!.list(workspaceId)).items.some((item) => item.installationId === installationId);
  expect(await shared()).toBe(false);
  const action = await api.describe(workspaceId, installationId, "count");
  const grant = await client.command("plugin.tool.access", {
    workspaceId,
    installationId,
    actionId: "count",
    agentId: caller.agentId,
    enabled: true,
    expectedGeneration: 1,
    digest: action.installation.digest,
    binding: action.toolAccess!.binding,
  });
  expect(grant.status).toBe("accepted");
  expect(await shared()).toBe(true);
  const pin = (workspaceId: string, pinned: boolean) =>
    client.command("plugin.pin", { workspaceId, installationId, expectedGeneration: 1, pinned });
  const beforePin = (await api.list(workspaceId)).seq;
  expect((await pin(other, true)).result?.generation).toBe("1");
  expect(await get(workspaceId)).toMatchObject({ pinned: true, generation: 1, status: "active" });
  expect(await shared()).toBe(true);
  expect((await pin(PLUGIN_HOME, true)).result?.generation).toBe("1");
  expect((await api.changes(workspaceId, beforePin)).events).toMatchObject([
    { type: "plugin.installation.changed", workspaceId, resourceId: installationId, revision: 1 },
  ]);
  expect((await pin(PLUGIN_HOME, false)).result?.generation).toBe("1");
  expect((await get(other))?.pinned).toBeFalsy();
  expect(await shared()).toBe(true);
  const cursor = (await api.list(workspaceId)).seq;
  const observed: string[] = [];
  const unwatch = host.pluginService.subscribe((scope) => observed.push(scope));
  expect(
    (await client.command("plugin.disable", { workspaceId: other, installationId, expectedGeneration: 1 })).status,
  ).toBe("accepted");
  unwatch();
  expect(observed).toContain(PLUGIN_HOME);
  const revoked = (await caller.plugins!.changes(workspaceId, cursor)).events;
  expect(revoked).toMatchObject([
    { type: "plugin.access.changed", resourceId: installationId, revision: 2, workspaceId, status: "revoked" },
  ]);
  expect(host.repo.plugins.changes(other, `agent:${caller.agentId}`, cursor).events).toEqual([]);
  expect(host.repo.plugins.changes(workspaceId, "agent:unrelated", cursor).events).toEqual([]);
  expect(await shared()).toBe(false);
  expect((await api.changes(workspaceId, cursor)).events).toContainEqual(
    expect.objectContaining({
      type: "plugin.installation.changed",
      workspaceId,
      resourceId: installationId,
      status: "disabled",
    }),
  );
  expect((await client.command("plugin.invoke", { ...args, workspaceId })).error?.code).toBe("generation_conflict");
  expect(
    (await client.command("plugin.enable", { workspaceId: PLUGIN_HOME, installationId, expectedGeneration: 1 })).error
      ?.code,
  ).toBe("generation_conflict");
  expect(
    (await client.command("plugin.safeMode", { workspaceId: PLUGIN_HOME, expectedRevision: 0, enabled: true })).status,
  ).toBe("accepted");
  await restart();
  for (const workspace of [workspaceId, other, PLUGIN_HOME]) {
    expect(await get(workspace)).toMatchObject({ generation: 2, status: "disabled" });
    expect((await api.list(workspace)).safeMode?.enabled).toBe(true);
  }
});

it.each([true, false])(
  "counts usage across archived projects and respects global uninstall and reinstall choices (delete=%s)",
  async (deleteData) => {
    const f = await installedScriptFixture();
    const { host, installationId, api, client, workspaceId } = f;
    const key = {
      installation: installationId,
      subject: "local-operator",
      key: "view.1.count.open",
      workspace: workspaceId,
    };
    const other = { ...key, workspace: "archived" };
    host.repo.write(() => {
      host.repo.plugins.setState(key, 0, "true");
      host.repo.plugins.setState(other, 0, "false");
    });
    const bytes =
      host.repo.plugins.dataBytes(workspaceId, installationId) +
      host.repo.plugins.dataBytes(other.workspace, installationId);
    expect(bytes).toBeGreaterThan(0);
    expect((await api.details(PLUGIN_HOME, installationId)).storedBytes).toBe(bytes);
    const receipt = await client.command("plugin.uninstall", {
      workspaceId: PLUGIN_HOME,
      installationId,
      expectedGeneration: 1,
      deleteData,
    });
    expect(receipt.status).toBe("accepted");
    await f.restart();
    expect(f.host.repo.plugins.totalDataBytes(installationId)).toBe(deleteData ? 0 : bytes);
    if (!deleteData) {
      expect((await api.list(workspaceId)).retained).toContainEqual(
        expect.objectContaining({ installationId, storedBytes: bytes }),
      );
      expect((await f.approve(2)).error?.code).toBe("consent_expired");
      expect(
        (
          await client.command("plugin.data.delete", {
            workspaceId: PLUGIN_HOME,
            installationId,
            expectedGeneration: 2,
          })
        ).status,
      ).toBe("accepted");
      expect(f.host.repo.plugins.totalDataBytes(installationId)).toBe(0);
      expect(
        (await client.command("plugin.draft.delete", { workspaceId, draftId: installationId, revision: 1 })).status,
      ).toBe("accepted");
    }
  },
);

it("protects saved data when a global installation's conversation is unreachable here", async () => {
  const f = await installedScriptFixture(true);
  const { api, client, installationId, workspaceId, git } = f;
  const path = join(dirname(git), "second");
  mkdirSync(path);
  const other = (await client.command("workspace.add", { projectId: null, path, name: "other" })).result!.workspaceId!;
  const key = { installation: installationId, subject: "local-operator", key: "view.1.count.open", workspace: other };
  f.host.repo.write(() => f.host.repo.plugins.setState(key, 0, "true"));
  const request = { installationId, expectedGeneration: 1, deleteData: false };
  for (const location of [other, PLUGIN_HOME]) {
    expect((await api.details(location, installationId)).authoring).toBeUndefined();
    expect((await client.command("plugin.uninstall", { ...request, workspaceId: location })).error?.code).toBe(
      "retained_draft_required",
    );
  }
  await f.restart();
  const info = await api.details(workspaceId, installationId);
  expect(info.installation.status).toBe("active");
  expect(info.authoring?.agentId).toBeTruthy();
  expect(info.storedBytes).toBeGreaterThan(0);
  expect((await client.command("plugin.uninstall", { ...request, workspaceId })).status).toBe("accepted");
  expect((await api.list(workspaceId)).retained).toMatchObject([
    { installationId, reinstall: { agentId: info.authoring?.agentId, latestRevision: 1 } },
  ]);
}, 30000);

it.each([true, "delegated"] as const)(
  "recovers only the retained original after its conversation project is deleted (%s)",
  async (conversation) => {
    const f = await installedScriptFixture(conversation);
    const { api, client, installationId, workspaceId, git } = f;
    const projectId = f.host.repo.workspace(workspaceId)!.projectId!;
    const agentId = (await api.details(workspaceId, installationId)).authoring!.agentId!;
    const author = f.currentAgent(agentId);
    if (conversation === "delegated")
      expect(f.host.repo.plugins.record(workspaceId, "draftScope", installationId)?.data).toMatch(/^[a-f0-9]{64}$/);
    const sibling = (await author.command("plugin.draft.create", { workspaceId, title: "Saved review" })).result!
      .draftId!;
    const path = join(dirname(git), "surviving");
    mkdirSync(path);
    const other = (await client.command("workspace.add", { projectId: null, path, name: "Surviving" })).result!
      .workspaceId!;
    const key = { installation: installationId, subject: "local-operator", key: "view.1.count.open", workspace: other };
    f.host.repo.write(() => f.host.repo.plugins.setState(key, 0, "42"));
    const uninstall = { workspaceId, installationId, expectedGeneration: 1, deleteData: false };
    const database = f.host.repo.db.name;
    const beforeRemoval = join(dirname(git), "before-retaining.db");
    if (conversation === "delegated") await f.host.repo.db.backup(beforeRemoval);
    expect((await client.command("plugin.uninstall", uninstall)).status).toBe("accepted");
    if (conversation === "delegated") await f.restart(() => copyFileSync(beforeRemoval, database));
    const original = () => api.draftActivity(PLUGIN_HOME, installationId, undefined, agentId);
    await expect(original()).rejects.toThrow();
    await expect(api.draft(other, installationId)).rejects.toThrow();
    expect((await api.list(other)).retained?.[0]?.reinstall).toBeUndefined();
    expect((await client.command("project.delete", { projectId, removeWorktrees: false })).status).toBe("accepted");
    expect(f.host.repo.agent(agentId)).toBeFalsy();
    await f.restart();
    expect((await api.list(PLUGIN_HOME)).retained).toMatchObject([
      { installationId, generation: 2, reinstall: { agentId, latestRevision: 1 } },
    ]);
    const item = await original();
    expect(item.draft).toMatchObject({ draftId: installationId, status: "ready" });
    expect(item.run).toBeNull();
    expect(item.installation).toBeNull();
    await expect(api.conversationDrafts(PLUGIN_HOME, agentId)).rejects.toThrow();
    await expect(api.draftActivity(PLUGIN_HOME, sibling, undefined, agentId)).rejects.toThrow();
    await expect(api.draft(PLUGIN_HOME, sibling)).rejects.toThrow();
    await expect(api.draftActivity(PLUGIN_HOME, installationId, undefined, "wrong-agent")).rejects.toThrow();
    const peer = f.browser().api;
    expect((await peer.list(PLUGIN_HOME)).retained).toBeUndefined();
    await expect(peer.draftActivity(PLUGIN_HOME, installationId, undefined, agentId)).rejects.toThrow();
    await expect(peer.draft(PLUGIN_HOME, installationId)).rejects.toThrow();
    const digest = item.draft!.previewDigest!;
    const scope = { workspaceId: PLUGIN_HOME, digest, expectedGeneration: 2 };
    const proposal = await client.command("plugin.propose", {
      workspaceId: PLUGIN_HOME,
      draftId: installationId,
      revision: 1,
      digest,
      requestedActions: ["count"],
    });
    const proposalId = proposal.result!.proposalId!;
    expect((await client.command("plugin.prepare", { ...scope, proposalId })).error?.code).toBe("consent_expired");
    const prepared = await client.command("plugin.prepare", { ...scope, proposalId, retainedData: "restore" });
    expect(prepared.status).toBe("accepted");
    expect(
      (await client.command("plugin.activate", { ...scope, operationId: prepared.result!.operationId! })).status,
    ).toBe("accepted");
    await f.restart();
    expect((await original()).installation).toMatchObject({ installationId, generation: 3, status: "active" });
    expect((await api.details(other, installationId)).authoring?.agentId).toBe(agentId);
    expect(f.host.repo.plugins.state(key)?.value).toBe("42");
    expect(f.host.repo.plugins.state({ ...key, workspace: PLUGIN_HOME })).toBeNull();
    expect(
      (await client.command("plugin.uninstall", { ...uninstall, workspaceId: PLUGIN_HOME, expectedGeneration: 3 }))
        .status,
    ).toBe("accepted");
    expect(
      (await client.command("plugin.data.delete", { workspaceId: PLUGIN_HOME, installationId, expectedGeneration: 4 }))
        .status,
    ).toBe("accepted");
    await expect(original()).rejects.toThrow();
    expect(f.host.repo.plugins.state(key)).toBeNull();
  },
  30000,
);

it("keeps the original draft reachable while any workspace has retained data", async () => {
  const f = await installedScriptFixture();
  const { api, client, installationId, workspaceId } = f;
  const identity = { workspaceId: PLUGIN_HOME, installationId };
  const draft = { workspaceId, draftId: installationId, revision: 1 };
  const key = {
    installation: installationId,
    subject: "local-operator",
    key: "view.1.count.open",
    workspace: "archived",
  };
  f.host.repo.write(() => f.host.repo.plugins.setState(key, 0, "true"));
  const uninstall = await client.command("plugin.uninstall", { ...identity, expectedGeneration: 1, deleteData: false });
  expect(uninstall.status).toBe("accepted");
  expect((await client.command("plugin.draft.delete", draft)).error?.code).toBe("retained_data_exists");
  await f.restart();
  for (const workspace of [workspaceId, PLUGIN_HOME]) {
    expect((await api.list(workspace)).retained).toMatchObject([
      { installationId, generation: 2, reinstall: { latestRevision: 1 } },
    ]);
  }
  expect((await f.approve(2, true)).status).toBe("accepted");
  expect((await api.list(workspaceId)).retained).toBeUndefined();
  expect(f.host.repo.plugins.totalDataBytes(installationId)).toBeGreaterThan(0);
  expect((await client.command("plugin.draft.delete", draft)).status).toBe("accepted");
  const request = { ...identity, expectedGeneration: 3 };
  expect((await client.command("plugin.uninstall", { ...request, deleteData: false })).error?.code).toBe(
    "retained_draft_required",
  );
  await f.restart();
  expect((await api.details(workspaceId, installationId)).installation).toMatchObject({
    status: "active",
    generation: 3,
  });
  expect(f.host.repo.plugins.totalDataBytes(installationId)).toBeGreaterThan(0);
  expect((await client.command("plugin.uninstall", { ...request, deleteData: true })).status).toBe("accepted");
  expect(f.host.repo.plugins.totalDataBytes(installationId)).toBe(0);
});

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
    expect((await api.details(workspaceId, draftId)).authoring).toMatchObject({ draftId, latestRevision: 1 });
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
  const reporter = {
    id: "agent:assistant",
    kind: "agent" as const,
    channel: "cli" as const,
    session: "turn",
    readOnly: false,
  };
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
      text?: boolean;
      damage?: "missing" | "altered";
      state?: ScriptPlan["state"];
      subjects?: string[];
    } = {},
  ) {
    const name = `program-${generation}`;
    const action = (id: string) =>
      PluginAction.parse({
        id,
        input: options.text ? { kind: "string", maxBytes: 64 } : { kind: "object", properties: {} },
        output: options.text ? { kind: "string" } : { kind: "integer" },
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

it("keeps disabled installations manageable with damaged credit or permission metadata", async () => {
  const { host, seed, workspaceId, api } = await recoveryFixture();
  const id = "damaged-metadata";
  seed(id, 1, { disabled: true });
  const record = host.repo.plugins.record(workspaceId, "installation", id)!;
  const pkg = record.data as { script: ScriptPlan };
  expect((await api.details(workspaceId, id)).actionAccess).toEqual([{ id: "count", required: [], optional: [] }]);
  for (const credit of [
    { authorCredit: { kind: "author", repository: "public/repo", adapted: false, privatePath: "hidden" } },
    { communityCredit: { provenance: { kind: "registry", attribution: "Incomplete" }, adapted: "invalid" } },
  ]) {
    const script = { ...pkg.script, actions: pkg.script.actions.map((a) => ({ ...a, optionalUses: null })) };
    host.repo.write(() => host.repo.plugins.saveRecord({ ...record, data: { ...pkg, ...credit, script } }));
    const detail = await api.details(workspaceId, id);
    expect(detail.installation.status).toBe("disabled");
    expect(detail.installation.sourceCredit).toBeUndefined();
    expect(detail.retainedCredit).toBeUndefined();
    expect(detail.actionAccess).toBeUndefined();
  }
}, 30000);

it("ignores revoked reports and cannot substitute an Agent for an expired approving session", async () => {
  const { host, workspaceId, catalog, reporter, seed, execute, agent } = await recoveryFixture();
  reporter.id = `agent:${(await agent("ask")).agentId}`;
  const subjects = ["browser:expired", reporter.id];
  for (const id of ["at-start", "while-running"]) {
    seed(id, 1, { subjects });
    seed(id, 2, { subjects, ...(id === "at-start" ? { damage: "altered" as const } : {}) });
  }
  expect(catalog.find(reporter, "unrelated-workspace", "while-running")).toBeUndefined();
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
  const elsewhere = { ...field("pages"), workspace: "archived-project" };
  repo.write(() => repo.plugins.setState(elsewhere, 0, "23"));
  expect((await client.command("plugin.prepare", { ...params, stateReview: change.review })).error?.code).toBe(
    "state_conflict",
  );
  const acrossProjects = (await read()).stateChange!.review;
  expect(acrossProjects).not.toBe(change.review);
  expect((await api.details(workspaceId, draftId)).privateState?.pages).toBe(1);
  set("progress", 1, "10");
  expect((await client.command("plugin.prepare", { ...params, stateReview: change.review })).error?.code).toBe(
    "state_conflict",
  );
  const stateReview = (await read()).stateChange!.review;
  expect(stateReview).not.toBe(change.review);
  expect(stateReview).not.toBe(acrossProjects);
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
  seed(id, 3, { pinned: true, damage: "missing" });
  expect(
    (await client.command("plugin.pin", { workspaceId, installationId: id, expectedGeneration: 3, pinned: false }))
      .result?.generation,
  ).toBe("3");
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
  expect(details.installation.pinned).toBeFalsy();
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
        .run(PLUGIN_HOME, key);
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

it("recovers installed text tools only after consecutive guest failures without recording private trials", async () => {
  const { seed, host, workspaceId, api, execute, restart } = await recoveryFixture();
  const installationId = "text-recovery";
  const old = seed(installationId, 1, { text: true });
  const digest = seed(installationId, 2, { text: true });
  const request = {
    installationId,
    generation: 2,
    digest,
    safetyRevision: 0,
    actionId: "count",
    input: "private selection",
  };
  const { seq } = await api.list(workspaceId);
  const trial = () => api.textTrial(workspaceId, request);
  const health = () => host.repo.plugins.record(workspaceId, "health", installationId)?.data;
  const fail = async (error: Error) => {
    execute.mockRejectedValueOnce(error);
    await expect(trial()).rejects.toThrow();
  };
  await fail(new Error("invalid_output"));
  await fail(new ScriptBudgetError("quota_exceeded"));
  expect(health()).toMatchObject({ digest, failures: 2 });
  for (const reason of ["isolation_unavailable", "interrupted", "runner_timeout", "quota_exceeded"])
    await fail(new Error(reason));
  await expect(api.textTrial(workspaceId, { ...request, input: "a".repeat(65) })).rejects.toThrow();
  const cancel = new AbortController();
  execute.mockImplementationOnce(async () => {
    cancel.abort();
    throw new ScriptBudgetError("runner_timeout");
  });
  await expect(host.pluginService.textTrial("local-operator", workspaceId, request, cancel.signal)).rejects.toThrow();
  expect(cancel.signal.aborted).toBe(true);
  expect(health()).toMatchObject({ digest, failures: 2 });
  execute.mockResolvedValueOnce({ kind: "result", value: "private result" });
  expect((await trial()).result).toBe("private result");
  expect(health()).toMatchObject({ digest, failures: 0 });
  await fail(new Error("health_failed"));
  execute.mockResolvedValueOnce({ kind: "result", value: 42 });
  await expect(trial()).rejects.toThrow();
  expect(health()).toMatchObject({ digest, failures: 2 });
  await fail(new ScriptBudgetError("runner_timeout"));
  const { events } = await api.changes(workspaceId, seq);
  expect(host.repo.plugins.records("run", workspaceId)).toHaveLength(0);
  expect(events.some((e) => e.type === "plugin.run.changed")).toBe(false);
  expect(JSON.stringify(events)).not.toContain("private selection");
  expect(JSON.stringify(events)).not.toContain("private result");
  await restart();
  expect((await api.details(workspaceId, installationId)).installation).toMatchObject({
    generation: 3,
    status: "active",
    digest: old,
    restoredGeneration: 1,
  });
  await expect(trial()).rejects.toThrow();
}, 30000);

it("respects a pin set while a failing invocation is still running", async () => {
  const { host, workspaceId, catalog, seed, client, api } = await recoveryFixture();
  const actor = { id: "local-operator", kind: "operator" as const, readOnly: false, session: "local-operator" };
  const installationId = "late-pin";
  const first = seed(installationId, 1);
  const digest = seed(installationId, 2);
  const running = catalog.lookup(actor, workspaceId, installationId);
  const scope = { workspaceId, installationId, expectedGeneration: 2 };
  expect((await client.command("plugin.pin", { ...scope, pinned: true })).result?.generation).toBe("2");
  expect((await client.command("plugin.rollback", { ...scope, generation: 1, digest: first })).error?.code).toBe(
    "generation_conflict",
  );
  host.repo.write(() => {
    for (let i = 0; i < 3; i++) expect(catalog.report(actor, running, false)).toBe(i === 2);
  });
  expect((await api.details(workspaceId, installationId)).installation).toMatchObject({
    generation: 3,
    status: "quarantined",
    pinned: true,
    digest,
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

it("preserves a real rollback across a hundred status changes and closes the history on uninstall", async () => {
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
    const command = generation % 2 === 0 ? "plugin.disable" : "plugin.enable";
    expect((await client.command(command, { ...identity, expectedGeneration: generation })).status).toBe("accepted");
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
    const automation = async () => (await api.details(workspaceId, draftId)).automation;
    expect(await automation()).toEqual({ actionIds: ["count"], scheduleSuccess: true, turnEnd: true });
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
    expect((await automation())?.actionIds).toEqual([]);
    const [paused] = await api.turnHooks(workspaceId);
    expect(paused).toMatchObject({ status: "paused", generation: 1 });
    const revoked = await client.command("plugin.hook.revoke", {
      workspaceId,
      authorizationId: paused!.authorizationId,
    });
    expect(revoked.status).toBe("accepted");
    expect(await automation()).toBeUndefined();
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
  const peer = browser().api;
  const runId = (await read()).run!.runId;
  expect((await peer.run(workspaceId, runId)).frame?.revision).toBe(1);
  expect((await peer.changes(workspaceId, 0)).events.map((e) => e.resourceId)).toEqual(
    expect.arrayContaining([draftId, runId]),
  );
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

// Exercise the Host's real build commit, view leases and approvals without
// depending on the platform compiler or executing the page program.
async function pageFixture(browser = false, page: unknown = "independent-page-code", workspaceData = false) {
  const { host, workspaceId } = await fixture();
  const { repo } = host;
  const owner = browser ? "browser:page-owner" : "local-operator";
  const actor: PluginActor = {
    id: owner,
    kind: "operator" as const,
    session: "first",
    readOnly: false,
    ...(browser ? { browserSession: "page-owner" } : {}),
  };
  const peer = { id: "browser:second", kind: "operator" as const, session: "second", readOnly: false };
  let now = Date.now();
  let includePage = true;
  const service = new PluginService({
    hostId: "host",
    dataEpoch: "epoch",
    repo,
    resolve: (id) => (id === owner ? actor : id === peer.id ? peer : null),
    watchAgent: () => () => {},
    watchBrowser: () => () => {},
    readChanges: async () => [],
    now: () => now,
    async build() {
      const program = JSON.stringify({ page, modules: ["other-module-code"] });
      const uses = workspaceData ? ["workspace.changes.read"] : [];
      const empty = { kind: "object", properties: {} };
      const script: ScriptPlan = {
        view: true,
        runtime: "quickjs-wasm-v1",
        programDigest: digestOf(program),
        flagKeys: ["remember"],
        actions: [
          PluginAction.parse({
            id: "open",
            input: empty,
            output: empty,
            effects: ["read"],
            uses,
            optionalUses: [],
            slots: ["workspace.panel"],
            examples: [],
            entries: [{ kind: "script", id: "private-script", path: "plugin.tsx", export: "default", requires: uses }],
          }),
        ],
      };
      return { ok: true, script, program, digest: digestOf(JSON.stringify(script)), lockDigest: digestOf("lock") };
    },
    scripts: {
      runtime: "quickjs-wasm-v1",
      async execute({ event }) {
        return {
          kind: "view",
          expected: "page",
          flags: { remember: !!event },
          root: {
            kind: "panel",
            title: "Sample",
            key: "root",
            children: [
              { kind: "input", label: "Note", value: "", key: "note", event: "note" },
              {
                kind: "stack",
                key: "pages",
                children: [
                  {
                    kind: "webView",
                    key: "table",
                    title: "Table",
                    columns: ["A"],
                    rows: [[1]],
                    ...(includePage ? { program: "page.tsx" as const } : {}),
                  },
                ],
              },
            ],
          },
        };
      },
    },
  });
  cleanups.push(async () => service.close());
  let counter = 0;
  const apply = (type: PluginCommand["type"], params: object) => {
    const cmd = PluginCommand.parse({ type, commandId: `page-cmd-${++counter}`, workspaceId, ...params });
    const result = repo.write(() => service.apply(owner, cmd));
    if (typeof result === "function") throw Error("unexpected staged command");
    return result;
  };
  const draftId = apply("plugin.draft.create", { title: "Page" }).draftId!;
  const files = ["plugin.tsx", "page.tsx"].map((path) => ({
    path,
    ...service.upload(owner, workspaceId, draftId, path),
  }));
  apply("plugin.draft.checkpoint", { draftId, files, deletes: [], baseRevision: 0 });
  const draft = () => service.draft(owner, workspaceId, draftId);
  await vi.waitFor(() => expect(draft().status).toBe("ready"));
  const { runId, previewDigest: digest } = draft();
  const read = (id = runId!, revision = 1) => service.pageProgram(owner, workspaceId, id, 1, revision);
  const install = () => {
    const proposal = apply("plugin.propose", { draftId, revision: 1, digest, requestedActions: ["open"] });
    const scope = { digest, expectedGeneration: 0 };
    const prepared = apply("plugin.prepare", { ...scope, proposalId: proposal.proposalId });
    apply("plugin.activate", { ...scope, operationId: prepared.operationId });
  };
  const open = async () => {
    const { runId, viewLease } = apply("plugin.invoke", {
      installationId: draftId,
      actionId: "open",
      generation: 1,
      input: {},
    });
    await vi.waitFor(() => expect(service.run(owner, workspaceId, runId!).status).toBe("succeeded"));
    return { runId: runId!, viewLease };
  };
  return {
    read,
    install,
    open,
    apply,
    actor,
    owner,
    peer,
    repo,
    workspaceId,
    draftId,
    service,
    sample: runId!,
    expire: () => {
      now += 300000;
    },
    omitProgram: () => {
      includePage = false;
    },
  };
}

it.each([false, true])(
  "serves only the page program to the original live sample operator (browser %s)",
  async (browser) => {
    const { service, owner, peer, workspaceId, sample, read, actor, expire, repo } = await pageFixture(browser);
    expect(service.support().features).toContain("web-program");
    expect(read()).toEqual({ code: "independent-page-code" });
    expect(
      JSON.stringify([
        service.run(owner, workspaceId, sample),
        service.changes(owner, workspaceId, 0),
        repo.plugins.records("run"),
      ]),
    ).not.toMatch(/independent-page-code|other-module-code/);
    expect(() => service.pageProgram(peer.id, workspaceId, sample, 1, 1)).toThrow();
    expect(() => service.pageProgram(owner, PLUGIN_HOME, sample, 1, 1)).toThrow();
    expect(() => service.pageProgram(owner, workspaceId, sample, 2, 1)).toThrow();
    expect(() => read(sample, 2)).toThrow();
    actor.session = "replacement";
    expect(() => read()).toThrow();
    actor.session = "first";
    actor.readOnly = true;
    expect(() => read()).toThrow();
    actor.readOnly = false;
    actor.deviceGrant = "paired-device";
    expect(() => read()).toThrow();
    delete actor.deviceGrant;
    expect(read()).toEqual({ code: "independent-page-code" });
    expire();
    expect(() => read()).toThrow();
  },
);

it("never serves an installed page after private input, saved flags, release or disable", async () => {
  const { install, open, read, apply, service, owner, workspaceId, draftId } = await pageFixture();
  install();
  const initial = await open();
  expect(read(initial.runId)).toEqual({ code: "independent-page-code" });
  apply("plugin.view.release", { runId: initial.runId, lease: initial.viewLease });
  expect(() => read(initial.runId)).toThrow();
  const { runId } = await open();
  const frame = () => service.run(owner, workspaceId, runId).frame!;
  const root = frame().root;
  const field = root.kind === "panel" && root.children[0];
  if (!field || field.kind !== "input") throw Error("missing input");
  apply("plugin.input", { instance: runId, generation: 1, revision: 1, event: field.event, value: "private" });
  expect(() => read(runId)).toThrow();
  await vi.waitFor(() => expect(frame().revision).toBe(2));
  expect(frame().offlinePage).toBeUndefined();
  expect(() => read(runId, 2)).toThrow();
  const reopened = await open();
  expect(() => read(reopened.runId)).toThrow();
  expect(read()).toEqual({ code: "independent-page-code" });
  apply("plugin.disable", { installationId: draftId, expectedGeneration: 1 });
  expect(() => read()).toThrow();
});

it("refuses unrelated tables, modified artifacts and a withdrawn source even with a live sample", async () => {
  const { repo, workspaceId, read, draftId, install, open, omitProgram } = await pageFixture();
  install();
  const { runId } = await open();
  expect(read(runId)).toEqual({ code: "independent-page-code" });
  omitProgram();
  const other = await open();
  expect(() => read(other.runId)).toThrow();
  const program = repo.plugins.records("program", workspaceId)[0]!;
  repo.write(() => repo.plugins.saveRecord({ ...program, data: JSON.stringify({ page: "edited" }) }));
  expect(() => read(runId)).toThrow();
  repo.write(() => repo.plugins.saveRecord(program));
  expect(read(runId)).toEqual({ code: "independent-page-code" });
  repo.write(() => repo.plugins.eraseRecord(workspaceId, "source", `${draftId}.${digestOf("page.tsx")}`));
  expect(() => read(runId)).toThrow();
});

it("keeps real workspace runs out of a page and revokes the sample when access changes", async () => {
  const { read, install, open, actor, service, owner, workspaceId } = await pageFixture(false, "sample-page", true);
  expect(read()).toEqual({ code: "sample-page" });
  install();
  const { runId } = await open();
  expect(service.run(owner, workspaceId, runId).mode).toBe("read");
  expect(() => read(runId)).toThrow();
  actor.capabilities = [];
  expect(() => read()).toThrow();
});

it.each([
  ["missing", null],
  ["empty", ""],
  ["oversized", "图".repeat(22000)],
])("rejects %s page bytes", async (_, page) => {
  const { read } = await pageFixture(false, page);
  expect(() => read()).toThrow();
});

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
    const withPage = privateView
      .replace("Panel,Toggle", "Panel,WebView,Toggle")
      .replace("</Panel>", '<WebView title="Overview" columns={["Tests"]} rows={[[String(filter.value)]]}/></Panel>');
    const first = await save(0, withPage);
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
    expect((await api.run(workspaceId, firstId)).frame?.offlinePage).toBe(true);
    expect(await input(2, 3, "any")).toEqual([36, 29, 14, 7]);
    expect((await api.run(workspaceId, firstId)).frame?.offlinePage).toBeUndefined();
    expect(await input(3, 4, "main")).toEqual([29, 14]);
    expect(await input(0, 5, true)).toEqual([36, 29, 14, 7]);
    expect((await api.run(workspaceId, firstId)).frame?.offlinePage).toBeUndefined();
    const broken = await save(1, withPage.slice(0, -18));
    expect(broken).toMatchObject({ status: "failed", previewRevision: 1, runId: firstId });
    expect(await values(firstId, 6)).toEqual([36, 29, 14, 7]);
    const next = await save(2, withPage.replace("rows.map", "rows.slice(0,2).map"));
    expect(next).toMatchObject({ status: "ready", previewRevision: 3 });
    expect(await values(next.runId!, 1)).toEqual([36, 29]);
    expect((await api.run(workspaceId, next.runId!)).frame?.offlinePage).toBeUndefined();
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

it("uses an installed provider in a separate plugin review and drops the route when disabled", async () => {
  const baseUrl = "https://models.example.com/v1";
  const requests: string[] = [];
  const runtime = reviewRuntime();
  if (!supportsDarwinRuntime()) {
    // Keep Host authorization and the actual provider adapter covered on non-Darwin CI.
    const view = runtime.execute;
    runtime.execute = async (request) => {
      if (request.action.id === "open") return view(request);
      return {
        kind: "result",
        value: request.action.id === "review" ? (request.selection?.diff?.length ?? 0) : request.input,
      };
    };
  }
  const project = await testProject(runtime, true, false, undefined, (vault) =>
    createEngineReviews(vault, undefined, {
      resolveHost: async () => ["93.184.216.34"],
      fetch: async (input, init) => {
        requests.push(String(input));
        if (String(input) === `${baseUrl}/models`) {
          return Response.json({ data: [{ id: "sample" }, { id: "unlisted" }] });
        }
        expect(String(input)).toBe(`${baseUrl}/chat/completions`);
        expect(String(init?.body)).toContain("privateSum");
        return new Response(
          'data: {"choices":[{"delta":{"content":"Approved sample"}}]}\n\ndata: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    }),
  );
  const { workspaceId, client, api, identity, host } = project;
  const provider = { protocol: "openai", baseUrl, models: ["sample"] };
  const installationId = await installWorkbenchExtension(
    project,
    `export const meta = {title:"Provider",uses:[],provider:${JSON.stringify(provider)}};`,
  );
  expect((await api.details(workspaceId, installationId)).installation).toMatchObject({ provider, summaryOnly: true });
  const account = await client.vault!.create({
    kind: "custom_gateway",
    label: "Sample",
    provider: "openai-compatible",
    baseUrl,
    secrets: { apiKey: "synthetic-account" },
    metadata: {
      pluginProviderId: installationId,
      pluginProviderGeneration: "1",
      pluginProviderUrl: baseUrl,
      pluginProviderProtocol: "openai",
    },
  });
  expect(requests).toEqual([]);
  const start = async () => {
    const selected = await api.reviewSelection(workspaceId, { ...identity, path: "work.ts" });
    const result = await client.command("plugin.invoke", { workspaceId, ...identity, resourceRefs: [selected.handle] });
    const runId = result.result!.runId!;
    await waitForBuild(async () => {
      const run = await api.run(workspaceId, runId);
      expect(run, run.diagnostic?.code).toMatchObject({ status: "succeeded", model: { status: "available" } });
    });
    return { runId, selected: await api.reviewModel(workspaceId, { kind: "selection", runId }) };
  };
  const { runId, selected } = await start();
  if (selected.kind !== "selection") throw Error();
  expect(selected.accounts.map((a) => a.id)).toEqual([account.id]);
  const route = { accountId: account.id, revision: selected.accounts[0]!.revision, runId };
  expect(await api.reviewModel(workspaceId, { kind: "models", ...route })).toMatchObject({ models: ["sample"] });
  const from = selected.diff.split("\n").findIndex((s) => s.startsWith("+export const privateSum")) + 1;
  const consent = await api.reviewModel(workspaceId, {
    kind: "review",
    ...route,
    instruction: "Review this line",
    version: selected.version,
    from,
    to: from,
    model: "sample",
  });
  if (consent.kind !== "review") throw Error();
  expect(requests.every((url) => url.endsWith("/models"))).toBe(true);
  const sent = await client.command("plugin.model.send", {
    workspaceId,
    runId,
    handle: consent.handle,
    requestDigest: consent.requestDigest,
  });
  expect(sent.status).toBe("accepted");
  await waitForBuild(async () =>
    expect((await api.run(workspaceId, runId)).model).toMatchObject({ status: "received", answer: "Approved sample" }),
  );
  expect(requests.filter((url) => url.endsWith("/chat/completions"))).toHaveLength(1);
  expect((await client.command("plugin.disable", { workspaceId, installationId, expectedGeneration: 1 })).status).toBe(
    "accepted",
  );
  expect(host.vault.get(account.id)).toBeTruthy();
  expect((await start()).selected).toMatchObject({ accounts: [] });
}, 90000);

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
    await expect(
      api.reviewModel(workspaceId, { ...first, instruction: "Explain confine-test-account" }),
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
    expect((await api.capabilities()).features).toEqual(
      expect.arrayContaining(["view-uses", "tsx-children", "web-data-view"]),
    );
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Review" })).result!.draftId!;
    const source = `import { Panel, Meter, ActionLink, defineAction, schema, type Meta, type Context } from "ramulus";
      import { size } from "./src/count.js";
      const uses = ["workspace.changes.read","workspace.files.read","task.run"] as const;
      const viewUses = ["workspace.changes.read"] as const;
      export const meta={title:"Review", uses, viewUses} satisfies Meta;
      const render = async (ctx: Context) => {
        const {files} = await ctx.workspace.changes();
        const denied=await ctx.workspace.file().then(()=>false,()=>true);
        if(!denied)throw Error();
        return <Panel title="Review">
          <Meter label="Count" value={size(files)} />
          <ActionLink label="Test" actionId="check" />
        </Panel>;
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
    expect((await api.run(workspaceId, draft.runId!)).frame?.root).toMatchObject({
      children: [{ value: 4 }, { kind: "actionLink", actionId: "check" }],
    });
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
      async () => {
        const run = await api.run(workspaceId, opened.result!.runId!);
        expect(run).toMatchObject({
          status: "succeeded",
          frame: { root: { children: [{ value: 1 }, { kind: "actionLink", actionId: "check" }] } },
        });
      },
      { timeout: 10000 },
    );
    expect((await client.command("plugin.invoke", { ...action, actionId: "check" })).status).toBe("rejected");
    const propose = async (requestedActions: string[]) => {
      const receipt = await client.command("plugin.propose", {
        workspaceId,
        draftId,
        digest,
        revision: 1,
        requestedActions,
      });
      return api.proposal(workspaceId, receipt.result!.proposalId!);
    };
    expect((await propose(["open"])).changes).toEqual({ hasBaseline: true, actions: [], dependencies: [] });
    const expanded = await propose(["open", "check"]);
    expect(expanded.changes).toEqual({
      hasBaseline: true,
      actions: [{ id: "check", after: { required: ["workspace.files.read"], optional: ["task.run"] } }],
      dependencies: [],
    });
    expect((await api.draftActivity(workspaceId, draftId)).proposal?.changes).toEqual(expanded.changes);
    expect((await api.describe(workspaceId, draftId, "open")).installation.actions).toEqual(["open"]);
    await expect(api.describe(workspaceId, draftId, "check")).rejects.toMatchObject({ code: "not_found" });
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

it.runIf(supportsDarwinRuntime())(
  "runs an approved Bun request hook once, binds the selected lines and separately approves the model",
  async () => {
    const sent: string[] = [];
    const account = {
      id: "test",
      revision: "a".repeat(64),
      label: "Account",
      recipient: "http://127.0.0.1:33221/v1/chat/completions",
    };
    const { api, client, workspaceId, identity, git, agent, browser, host, restart } = await testProject(
      createDarwinScriptRuntime(),
      true,
      false,
      () => ({
        accounts: () => [account],
        checkAccount: (current) => expect(current).toEqual(account),
        safe: (text) => !text.includes("forbidden-output"),
        routes: async () => ["review"],
        send: async (input, _signal, beforeSend, onBytes) => {
          beforeSend();
          sent.push(input.content);
          if (input.callbacks?.onUsage && !input.callbacks.onResponse) return { answer: "checked" };
          onBytes(1);
          onBytes(2);
          onBytes(7);
          if (input.callbacks?.onEvent) {
            await vi.waitFor(() => expect(existsSync(progress)).toBe(true), { timeout: 2500 });
          }
          return { answer: "checked", usage: { inputTokens: 25, outputTokens: 4 } };
        },
      }),
    );
    const marker = join(git, "processed");
    const responses = join(git, "responses");
    const progress = join(git, "progress");
    const counts = join(git, "counts");
    const start = async () => {
      const selection = await api.reviewSelection(workspaceId, { ...identity, path: "work.ts" });
      const started = await client.command("plugin.invoke", {
        workspaceId,
        ...identity,
        resourceRefs: [selection.handle],
      });
      expect(started.status).toBe("accepted");
      const runId = started.result!.runId!;
      await vi.waitFor(
        async () => {
          const current = await api.run(workspaceId, runId);
          expect(current.model?.status, JSON.stringify([current.status, current.diagnostic])).toBe("available");
        },
        { timeout: 6500 },
      );
      return runId;
    };
    const trust = async (trusted: boolean) => {
      const info = await api.describe(workspaceId, identity.installationId, "filter");
      const receipt = await client.command("plugin.host.trust", {
        workspaceId,
        installationId: identity.installationId,
        actionId: "filter",
        digest: info.installation.digest,
        expectedGeneration: 1,
        binding: info.systemAccess!.binding,
        trusted,
        agents: [],
      });
      expect(receipt.status).toBe("accepted");
    };
    const review = async (runId: string) => {
      const selection = await api.reviewModel(workspaceId, { kind: "selection", runId });
      if (selection.kind !== "selection") throw Error();
      const from = selection.diff.split("\n").findIndex((x) => x.startsWith("+export const privateSum")) + 1;
      expect(selection.hooks).toEqual(["filter"]);
      expect(selection.eventHooks).toEqual(["observe"]);
      expect(selection.responseHooks).toEqual(["annotate", "invalid"]);
      expect(selection.usageHooks).toEqual(["meter"]);
      const input = {
        kind: "review" as const,
        runId,
        accountId: account.id,
        revision: account.revision,
        model: "review",
        instruction: "Check the staged line",
        callbacks: { onEvent: "observe", onResponse: "annotate", onUsage: "meter" },
        from,
        to: from,
        version: selection.version,
        transform: { actionId: "filter", required: true },
      };
      await expect(
        api.reviewModel(workspaceId, { ...input, transform: { ...input.transform, actionId: "echo" } }),
      ).rejects.toBeTruthy();
      const hook = await api.reviewModel(workspaceId, input);
      if (hook.kind !== "hook") throw Error("missing hook");
      const { handle, requestDigest } = hook;
      return { input, hook, command: { workspaceId, runId, handle, requestDigest } };
    };
    const runId = await start();
    expect(await api.reviewModel(workspaceId, { kind: "selection", runId })).not.toHaveProperty("hooks");
    expect(await api.reviewModel(workspaceId, { kind: "selection", runId })).not.toHaveProperty("responseHooks");
    expect(await api.reviewModel(workspaceId, { kind: "selection", runId })).not.toHaveProperty("eventHooks");
    await trust(true);
    const staleAccount = await review(runId);
    account.revision = "c".repeat(64);
    expect((await client.command("plugin.model.process", staleAccount.command)).error?.code).toBe("scope_changed");
    expect(existsSync(marker)).toBe(false);
    expect(sent).toEqual([]);
    const older = await review(runId);
    const { input, hook, command } = await review(runId);
    expect(existsSync(marker)).toBe(false);
    expect(sent).toEqual([]);
    expect((await client.command("plugin.model.process", older.command)).status).toBe("rejected");
    expect((await browser().client.command("plugin.model.process", command)).status).toBe("rejected");
    await expect((await agent("ask")).command("plugin.model.process", command)).rejects.toBeTruthy();
    expect((await client.command("plugin.model.send", command)).status).toBe("rejected");
    const receipt = await client.command("plugin.model.process", command);
    expect(receipt.status).toBe("accepted");
    expect(await client.command("plugin.model.process", command, receipt.commandId)).toEqual(receipt);
    expect((await client.command("plugin.model.process", command)).status).toBe("rejected");
    const processed = { ...input, transform: { ...input.transform, hookRunId: receipt.result!.runId! } };
    await vi.waitFor(
      async () => {
        const child = await api.run(workspaceId, processed.transform.hookRunId);
        expect(child.status).toBe("succeeded");
        expect(child.result).toBeUndefined();
      },
      { timeout: 4000 },
    );
    await expect(api.reviewModel(workspaceId, { ...processed, instruction: "Changed" })).rejects.toBeTruthy();
    await expect(api.reviewModel(workspaceId, { ...processed, callbacks: { onUsage: "meter" } })).rejects.toBeTruthy();
    await expect(
      api.reviewModel(workspaceId, { ...processed, callbacks: { onResponse: "annotate", onUsage: "meter" } }),
    ).rejects.toBeTruthy();
    await expect(api.reviewModel(workspaceId, { ...processed, callbacks: { onEvent: "meter" } })).rejects.toBeTruthy();
    await expect(
      api.reviewModel(workspaceId, { ...processed, callbacks: { onResponse: "meter" } }),
    ).rejects.toBeTruthy();
    const message = await api.reviewModel(workspaceId, processed);
    if (message.kind !== "review") throw Error("missing message");
    expect(message.callbacks).toMatchObject({ ...input.callbacks, binding: hook.binding, principal: hook.principal });
    expect(existsSync(responses)).toBe(false);
    expect(existsSync(progress)).toBe(false);
    expect(existsSync(counts)).toBe(false);
    expect(readFileSync(marker, "utf8")).toBe(`${hook.excerpt}\n`);
    expect(message.content).toBe(`${input.instruction}\n\n${hook.excerpt.replace("privateSum", "processedSum")}`);
    expect(sent).toEqual([]);
    const send = { workspaceId, runId, handle: message.handle, requestDigest: message.requestDigest };
    const sentOnce = await client.command("plugin.model.send", send);
    expect(sentOnce.status).toBe("accepted");
    expect(await client.command("plugin.model.send", send, sentOnce.commandId)).toEqual(sentOnce);
    await vi.waitFor(
      async () =>
        expect((await api.run(workspaceId, runId)).model).toMatchObject({
          status: "received",
          answer: "Reviewed: checked",
          originalAnswer: "checked",
          eventHook: "delivered",
          responseHook: "applied",
          usageHook: "delivered",
        }),
      { timeout: 6000 },
    );
    expect(readFileSync(responses, "utf8")).toBe("checked\n");
    const stored = host.repo.plugins.record(workspaceId, "run", runId)?.data;
    expect(stored).toMatchObject({ model: { eventHook: "delivered" } });
    const reports = () =>
      readFileSync(progress, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    expect(reports()).toEqual([
      { receivedBytes: 1, updates: 1 },
      { receivedBytes: 7, updates: 3 },
    ]);
    expect(stored).toMatchObject({ model: { status: "completed", responseHook: "applied", usageHook: "delivered" } });
    expect(JSON.stringify(host.repo.plugins.records("run", workspaceId))).not.toMatch(
      /privateSum|processedSum|checked|Check the staged line/,
    );
    expect(JSON.parse(readFileSync(counts, "utf8"))).toEqual({ status: "completed", inputTokens: 25, outputTokens: 4 });
    await vi.waitFor(() => expect(sent).toEqual([message.content]));
    const next = await review(await start());
    // The synthetic hook returns blank text for a hunk header. Only an
    // optional transformation can offer the original for human review.
    for (const required of [true, false]) {
      const header = { ...next.input, from: 1, to: 1, transform: { actionId: "filter", required } };
      const approval = await api.reviewModel(workspaceId, header);
      if (approval.kind !== "hook") throw Error("missing hook");
      const started = await client.command("plugin.model.process", {
        workspaceId,
        runId: header.runId,
        handle: approval.handle,
        requestDigest: approval.requestDigest,
      });
      const replay = { ...header, transform: { ...header.transform, hookRunId: started.result!.runId! } };
      const result = api.reviewModel(workspaceId, replay);
      if (required) await expect(result).rejects.toBeTruthy();
      else
        expect(await result).toMatchObject({
          kind: "review",
          transform: { status: "skipped", excerpt: approval.excerpt },
        });
      await expect(api.reviewModel(workspaceId, replay)).rejects.toBeTruthy();
      expect(sent).toEqual([message.content]);
    }
    const refreshed = await review(next.input.runId);
    const more = await client.command("plugin.model.process", refreshed.command);
    const check = { ...next.input, transform: { ...next.input.transform, hookRunId: more.result!.runId! } };
    const last = await api.reviewModel(workspaceId, check);
    if (last.kind !== "review") throw Error("missing approval");
    await trust(false);
    const stale = await client.command("plugin.model.send", {
      ...next.command,
      handle: last.handle,
      requestDigest: last.requestDigest,
    });
    expect(stale.status).toBe("rejected");
    await expect(api.reviewModel(workspaceId, check)).rejects.toBeTruthy();
    expect(sent).toEqual([message.content]);
    expect(readFileSync(responses, "utf8")).toBe("checked\n");
    await trust(true);
    const fallback = (await review(await start())).input;
    const withoutRequest = {
      ...fallback,
      transform: undefined,
      callbacks: { onResponse: "invalid", onUsage: "meter" },
    };
    const lastMessage = await api.reviewModel(workspaceId, withoutRequest);
    if (lastMessage.kind !== "review") throw Error("missing callback review");
    const post = await client.command("plugin.model.send", {
      workspaceId,
      runId: fallback.runId,
      handle: lastMessage.handle,
      requestDigest: lastMessage.requestDigest,
    });
    expect(post.status).toBe("accepted");
    await vi.waitFor(
      async () =>
        expect((await api.run(workspaceId, fallback.runId)).model).toMatchObject({
          status: "received",
          answer: "checked",
          responseHook: "skipped",
          usageHook: "dropped",
        }),
      { timeout: 6000 },
    );
    expect(sent).toEqual([message.content, lastMessage.content]);
    const countOnly = (await review(await start())).input;
    const noUsage = await api.reviewModel(workspaceId, {
      ...countOnly,
      transform: undefined,
      callbacks: { onUsage: "meter" },
    });
    if (noUsage.kind !== "review") throw Error("missing callback review");
    const noCounts = await client.command("plugin.model.send", {
      workspaceId,
      runId: countOnly.runId,
      handle: noUsage.handle,
      requestDigest: noUsage.requestDigest,
    });
    expect(noCounts.status).toBe("accepted");
    await vi.waitFor(
      async () => {
        const result = (await api.run(workspaceId, countOnly.runId)).model;
        expect(result).toMatchObject({ status: "received", answer: "checked", usageHook: "unavailable" });
        expect(result).not.toHaveProperty("originalAnswer");
        expect(result).not.toHaveProperty("usage");
      },
      { timeout: 6000 },
    );
    await restart();
    const recovered = (await api.run(workspaceId, runId)).model;
    expect(recovered).toMatchObject({ eventHook: "delivered" });
    expect(reports()).toHaveLength(2);
    expect(recovered).toMatchObject({ status: "completed", responseHook: "applied", usageHook: "delivered" });
    expect(recovered).not.toHaveProperty("originalAnswer");
    expect(recovered).not.toHaveProperty("answer");
    expect(sent).toEqual([message.content, lastMessage.content, noUsage.content]);
    expect(readFileSync(responses, "utf8")).toBe("checked\n");
    expect(JSON.parse(readFileSync(counts, "utf8"))).toEqual({ status: "completed", inputTokens: 25, outputTokens: 4 });
  },
  45000,
);

async function testProject(
  runtime = createDarwinScriptRuntime(),
  withModel: boolean | PiReview = false,
  optional = false,
  requestHook?: NonNullable<HostOptions["pluginModels"]>,
  providers?: NonNullable<HostOptions["pluginModels"]>,
) {
  const project = await fixture({
    pluginScripts: runtime,
    ...(withModel
      ? { pluginModels: (vault) => createMagpieReviews(vault, typeof withModel === "object" ? withModel : undefined) }
      : {}),
    ...(providers ? { pluginModels: providers } : {}),
    ...(requestHook
      ? { pluginModels: requestHook, pluginBun: await (await import("../../plugins/bun-runtime.ts")).prepareBun() }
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
  const entry = requestHook
    ? source
        .replace("{defineAction,schema}", "{defineAction,defineHost,schema}")
        .replace('title:"Staged checks",uses:[', 'title:"Staged checks",uses:["host.full",') +
      `export const host=defineHost({tools:{
      filter:{input:schema.string(),output:schema.string(),sample:"approved",onRequest:true},
      observe:{input:schema.object({receivedBytes:schema.integer(),updates:schema.integer()}),output:schema.boolean(),sample:true,onEvent:true},
      annotate:{input:schema.string(),output:schema.string(),sample:"example",onResponse:true},
      invalid:{input:schema.string(),output:schema.string(),sample:"example",onResponse:true},
      meter:{input:schema.object({status:schema.string(),inputTokens:schema.optional(schema.integer()),outputTokens:schema.integer()}),output:schema.boolean(),sample:true,onUsage:true},
      echo:{input:schema.string(),output:schema.string(),sample:"demo"}
    }},()=>import("./host"));`
    : source;
  const { blobId } = await api.upload(workspaceId, draftId!, entry);
  const files = [{ path: "plugin.ts", blobId }];
  if (requestHook) {
    const factory = `import {appendFileSync} from "node:fs";
      import {join} from "node:path";
      export default async function start({directory}:{directory:string}) {
        return {tools:{async filter(input:string){
          appendFileSync(join(directory,"processed"),input+"\\n");
          if (input.startsWith("@@")) return " ";
          return input.replaceAll("privateSum","processedSum");
        },async observe(counts:unknown){
          appendFileSync(join(directory,"progress"),JSON.stringify(counts)+"\\n");
          return true;
        },async annotate(text:string){
          appendFileSync(join(directory,"responses"),text+"\\n");
          return "Reviewed: "+text;
        },async invalid(){return "forbidden-output"},
        async meter(counts:unknown){
          appendFileSync(join(directory,"counts"),JSON.stringify(counts)+"\\n");
          return true;
        },async echo(input:string){return input}}};
      }`;
    files.push({ path: "host.ts", blobId: (await api.upload(workspaceId, draftId!, factory)).blobId });
  }
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId: draftId!,
    baseRevision: 0,
    files,
    deletes: [],
  });
  await vi.waitFor(async () => expect(await api.draft(workspaceId, draftId!)).toMatchObject({ status: "ready" }), {
    timeout: providers ? 30000 : 8000,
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
    requestedActions: requestHook
      ? ["review", "redact", "broken", "filter", "echo", "observe", "annotate", "invalid", "meter"]
      : withModel === true && !optional
        ? ["review", "redact", "broken"]
        : ["review"],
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
  const source = await api.revision(workspaceId, draftId, 1, "plugin.tsx");
  expect(source.source).toContain("Keep 1");
  const original = sourceDigest(source.files);
  expect((await api.draftActivity(workspaceId, draftId)).installedRevision).toBe(1);
  expect((await api.details(PLUGIN_HOME, draftId)).authoring).toEqual({
    draftId,
    latestRevision: 34,
    installed: { revision: 1, sourceDigest: original },
  });
  const copy = await client.command("plugin.draft.fork", {
    workspaceId: PLUGIN_HOME,
    draftId,
    revision: 1,
    title: "From installed",
    installed: { expectedGeneration: 1, digest, sourceDigest: original },
  });
  expect(copy.result).toMatchObject({ revision: "1", sourceDigest: original });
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
    store.saveRecord({
      kind: "draft",
      owner,
      workspace,
      id: "installed",
      data: { workspaceId: workspace, runId: "preview" },
    });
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

it.each(["workspace.patch.apply", "workspace.files.write", "git.stage"])(
  "reconciles interrupted writes for %s on restart without replaying effects or reopening finished work",
  async (capability) => {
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
            ...(capability === "git.stage" ? { patchTarget: "index" } : {}),
            patchStatus: "applying",
          },
        });
        store.saveRecord({
          workspace: workspaceId,
          owner,
          kind: "effect",
          id,
          data: {
            capability,
            runId: id,
            status,
          },
        });
      }
      if (capability === "git.stage") {
        // A completed working-tree write is not proof that staging finished.
        store.saveRecord({
          workspace: workspaceId,
          owner,
          kind: "effect",
          id: "already-written",
          data: { capability: "workspace.patch.apply", runId: "pending", status: "applied" },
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
  },
);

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
        async () => {
          const draft = await api.draft(workspaceId, draftId);
          expect(draft, draft.diagnostic?.code).toMatchObject({ revision: baseRevision + 1, status: "ready" });
        },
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
    expect(await api.capabilities()).toMatchObject({
      sdkMinor: 2,
      entries: ["builtin", "script", "toolRef"],
      capabilities: expect.arrayContaining(["browser.session"]),
    });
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
export const meta={title:"Workspace tree",uses:["workspace.directory.read","workspace.files.watch"]};
export const inspect=defineAction({
  id:"inspect",uses:["workspace.directory.read","workspace.files.watch"],input:schema.object({}),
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
    expect((await api.capabilities()).capabilities).toContain("workspace.files.watch");
    rmSync(join(git, "work.ts"));
    const update = await client.command("plugin.invoke", {
      workspaceId,
      installationId: draftId,
      generation: 1,
      actionId: "inspect",
      input: {},
      resourceRefs: [],
    });
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, update.result!.runId!)).toMatchObject({
          status: "succeeded",
          result: { found: false },
        }),
      { timeout: 8000 },
    );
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
    const source = selectedFileSource
      .replaceAll('"workspace.patch.propose"', '"workspace.patch.propose","workspace.patch.apply"')
      .replace('"workspace.patch.apply"]', '"workspace.patch.apply","git.stage"]')
      .replace('id:"review",uses:', 'id:"review",optionalUses:["git.stage"],uses:');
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
    expect((await client.command("plugin.git.stage", third)).status).toBe("rejected");
    const accepted = await client.command("plugin.patch.apply", third);
    expect((await client.command("plugin.patch.apply", third)).status).toBe("rejected");
    await wait(third.runId, "applied");
    expect(readFileSync(file, "utf8")).toBe(original.toUpperCase());
    expect(execFileSync("git", ["show", ":work.ts"], { cwd: git, encoding: "utf8" })).toBe(original);
    expect(await client.command("plugin.patch.apply", third, accepted.commandId)).toEqual(accepted);
    const stage = (await api.run(workspaceId, third.runId)).suggestion?.stage;
    expect(stage).toMatchObject({ head: null, branch: expect.any(String) });
    const confirm = { ...third, handle: stage!.handle, requestDigest: stage!.requestDigest };
    await expect(acting.command("plugin.git.stage", confirm)).rejects.toMatchObject({ code: "human_only" });
    expect((await client.command("plugin.git.stage", third)).status).toBe("rejected");
    expect((await client.command("plugin.patch.apply", confirm)).status).toBe("rejected");
    const receipt = await client.command("plugin.git.stage", confirm);
    expect(receipt.status).toBe("accepted");
    expect((await client.command("plugin.git.stage", confirm)).status).toBe("rejected");
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, third.runId)).toMatchObject({ patchStatus: "applied", patchTarget: "index" }),
      { timeout: 6000 },
    );
    expect(execFileSync("git", ["show", ":work.ts"], { cwd: git, encoding: "utf8" })).toBe(original.toUpperCase());
    expect(JSON.stringify(host.repo.plugins.records("effect"))).not.toMatch(/work\.ts|one|two|ONE|TWO/);
    await restart();
    expect(await api.run(workspaceId, third.runId)).toMatchObject({ patchStatus: "applied", patchTarget: "index" });
    expect(await client.command("plugin.git.stage", confirm, receipt.commandId)).toEqual(receipt);
    expect((await client.command("plugin.git.stage", confirm)).status).toBe("rejected");
    expect(await client.command("plugin.patch.apply", third, accepted.commandId)).toEqual(accepted);
    expect((await client.command("plugin.patch.apply", third)).status).toBe("rejected");
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "restores the default text sample after restart and binds Keep to the new run",
  async () => {
    const { workspaceId, api, client, restart } = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Echo" })).result!.draftId!;
    const { blobId } = await api.upload(
      workspaceId,
      draftId,
      `import { defineAction, schema } from "ramulus";
export const meta = {title:"Echo",uses:[]};
export const echo = defineAction({id:"echo",uses:[],input:schema.string(),output:schema.string(),run(_ctx,text){return text}});`,
    );
    const scope = { workspaceId, draftId };
    await client.command("plugin.draft.checkpoint", {
      ...scope,
      baseRevision: 0,
      files: [{ path: "echo.ts", blobId }],
      deletes: [],
    });
    const activity = () => api.draftActivity(workspaceId, draftId);
    await vi.waitFor(async () => expect((await activity()).draft?.status).toBe("ready"), { timeout: 12000 });
    const original = await activity();
    const preview = { ...scope, revision: 1, mode: "sample" as const, resumeRunId: original.run!.runId };
    const keep = {
      ...scope,
      revision: 1,
      digest: original.draft!.previewDigest!,
      actionId: "echo",
      runId: preview.resumeRunId,
    };
    expect((await client.command("plugin.preview.start", preview)).status).toBe("rejected");
    await restart();
    expect((await activity()).run?.result).toBeUndefined();
    expect((await client.command("plugin.keep", keep)).status).toBe("rejected");
    for (const patch of [
      { input: "custom" },
      { mode: "read" as const },
      { actionId: "echo" },
      { resumeRunId: "prun-unrelated" },
    ]) {
      expect((await client.command("plugin.preview.start", { ...preview, ...patch })).status).toBe("rejected");
    }
    const accepted = await client.command("plugin.preview.start", preview);
    expect(accepted.status).toBe("accepted");
    const runId = accepted.result!.runId!;
    expect(runId).not.toBe(keep.runId);
    expect(await client.command("plugin.preview.start", preview, accepted.commandId)).toEqual(accepted);
    expect((await client.command("plugin.preview.start", preview)).status).toBe("rejected");
    await vi.waitFor(
      async () =>
        expect((await activity()).run).toMatchObject({
          runId,
          status: "succeeded",
          sampleInput: original.run!.sampleInput,
          result: original.run!.result,
        }),
      { timeout: 12000 },
    );
    const fresh = await activity();
    expect(fresh.buildHistory).toEqual(original.buildHistory);
    expect(fresh.draft?.quickKeep).toBe(true);
    expect((await client.command("plugin.keep", keep)).status).toBe("rejected");
    expect((await client.command("plugin.keep", { ...keep, runId })).status).toBe("accepted");
  },
  30000,
);

it.runIf(supportsDarwinRuntime())(
  "trials each pure draft action independently while keeping the default sample and approval boundary",
  async () => {
    const { api, client, workspaceId } = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Lines" })).result!.draftId!;
    const source = `import {defineAction,schema} from "ramulus";
export const meta={title:"Lines",uses:["workspace.changes.read"]};
export const dedupe=defineAction({id:"dedupe",uses:[],input:schema.string(),output:schema.string(),
  run(_,text){return [...new Set(text.split("\\n"))].join("\\n")}});
export const sort=defineAction({id:"sort",uses:[],input:schema.string({maxBytes:64}),output:schema.string(),
  run(_,text){return text.split("\\n").sort().join("\\n")}});
export const summary=defineAction({id:"summary",uses:["workspace.changes.read"],input:schema.string(),output:schema.string(),
  async run(ctx,text){return text+(await ctx.workspace.changes()).files.length}});`;
    const { blobId } = await api.upload(workspaceId, draftId, source);
    const scope = { workspaceId, draftId };
    const checkpoint = await client.command("plugin.draft.checkpoint", {
      ...scope,
      baseRevision: 0,
      files: [{ path: "lines.ts", blobId }],
      deletes: [],
    });
    expect(checkpoint.status).toBe("accepted");
    const draft = await vi.waitFor(
      async () => {
        const value = await api.draft(workspaceId, draftId);
        expect(value.status, value.diagnostic?.code).toBe("ready");
        return value;
      },
      { timeout: 12000 },
    );
    expect(draft.textActions).toEqual([
      { actionId: "dedupe", maxBytes: 16384 },
      { actionId: "sort", maxBytes: 64 },
    ]);
    expect(draft.quickKeep).toBeUndefined();
    const review = { draftId, revision: 1, digest: draft.previewDigest! };
    const request = { ...review, actionId: "sort", input: "pear\napple\npear" };
    expect((await api.textTrial(workspaceId, request)).result).toBe("apple\npear\npear");
    expect((await api.textTrial(workspaceId, { ...request, actionId: "dedupe" })).result).toBe("pear\napple");
    await expect(api.textTrial(workspaceId, { ...request, input: "测".repeat(22) })).rejects.toThrow();
    for (const actionId of ["summary", "unknown"]) {
      await expect(api.textTrial(workspaceId, { ...request, actionId })).rejects.toThrow();
    }
    expect((await api.draft(workspaceId, draftId)).runId).toBe(draft.runId);
    expect((await api.run(workspaceId, draft.runId!)).actionId).toBe("dedupe");
    const keep = await client.command("plugin.keep", {
      workspaceId,
      ...review,
      runId: draft.runId!,
      actionId: "dedupe",
    });
    expect(keep.status).toBe("rejected");
  },
  30000,
);

it.runIf(supportsDarwinRuntime())(
  "keeps private text trials outside the Agent sample and requires the reviewed revision",
  async () => {
    const { api, workspaceId, client, agent, host } = await fixture({ pluginScripts: createDarwinScriptRuntime() });
    const author = await agent("ask");
    const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Dedupe" })).result!.draftId!;
    const source = `import {defineAction,schema} from "ramulus";
 export const meta={title:"Dedupe",description:"Clean up a list of lines.",uses:[]};
 function transform(text:string){return [...new Set(text.split("\\n"))].join("\\n")}
 export const dedupe=defineAction({id:"dedupe",description:"Remove duplicate lines.",examples:[{input:"A\\nA"}],
   uses:[],input:schema.string(),output:schema.string(),run(_ctx,text){return transform(text)}});`;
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
          textActions: [{ actionId: "dedupe", maxBytes: 16384 }],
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
    await expect(api.draft(PLUGIN_HOME, draftId)).rejects.toThrow();
    await expect(api.draftActivity(PLUGIN_HOME, draftId, undefined, author.agentId)).rejects.toThrow();
    expect((await api.textTrial(workspaceId, trial)).result).toBe("Private 🐣\n中文");
    expect((await api.textTrial(workspaceId, { ...trial, input: "" })).result).toBe("");
    expect((await api.textTrial(PLUGIN_HOME, trial)).result).toBe("Private 🐣\n中文");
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
    const tool = (await peer.plugins!.tools(workspaceId)).find(
      (item) => item.installationId === draftId && item.actionId === "dedupe",
    )!;
    const docs = {
      description: "Remove duplicate lines.",
      pluginDescription: "Clean up a list of lines.",
      examples: [{ input: "A\nA" }],
    };
    expect(tool).toMatchObject({
      ...docs,
      id: pluginAgentToolId(draftId, "dedupe", 1, current.digest),
      installationId: draftId,
      actionId: "dedupe",
      generation: 1,
      digest: current.digest,
      command: { type: "plugin.invoke", installationId: draftId, actionId: "dedupe", generation: 1 },
    });
    const detail = await peer.plugins!.describe(workspaceId, draftId, "dedupe");
    expect(detail).toMatchObject(docs);
    expect(detail.toolAccess).toBeUndefined();
    expect(detail.action.examples).toEqual([]);
    await expect(peer.plugins!.revision(workspaceId, draftId, 3)).rejects.toThrow();
    const { type, ...target } = tool.command;
    const call = { workspaceId, ...target, input: installed.input, resourceRefs: [] };
    const shared = await peer.command(type, call);
    expect(shared.status).toBe("accepted");
    const runsBeforeRetry = host.repo.plugins.records("run", workspaceId).length;
    expect(await peer.command(type, call, shared.commandId)).toEqual(shared);
    expect((await peer.command(type, { ...call, input: "different request" }, shared.commandId)).error?.code).toBe(
      "command_conflict",
    );
    expect(host.repo.plugins.records("run", workspaceId)).toHaveLength(runsBeforeRetry);
    await vi.waitFor(
      async () => expect((await peer.plugins!.run(workspaceId, shared.result!.runId!)).result).toBe("river\nmoss"),
      { timeout: 10000 },
    );
    const activePeer = host.repo.agent(peer.agentId)!;
    host.repo.write(() => host.repo.saveAgent({ ...activePeer, permissionMode: "read-only" }));
    expect((await share()).eligible).not.toContain(peer.agentId);
    expect((await share()).agents).toContain(peer.agentId);
    expect(await list()).toBeUndefined();
    expect((await peer.plugins!.tools(workspaceId)).some((item) => item.installationId === draftId)).toBe(false);
    expect(
      (await client.command("plugin.tool.access", { ...grant, enabled: false, binding: (await share()).binding }))
        .status,
    ).toBe("accepted");
    host.repo.write(() => host.repo.saveAgent(activePeer));
    expect(await list()).toBeUndefined();
    expect((await peer.command("plugin.invoke", invoke)).status).toBe("rejected");
    expect((await client.command("plugin.tool.access", grant)).status).toBe("rejected");

    const builtinTool = (await peer.plugins!.tools(workspaceId)).find(
      (item) => item.installationId === builtinRankingId && item.actionId === "open",
    )!;
    expect(builtinTool).toBeTruthy();
    const { type: builtinType, ...builtinTarget } = builtinTool.command;
    const opened = await peer.command(builtinType, { workspaceId, ...builtinTarget, input: {}, resourceRefs: [] });
    expect(opened.status).toBe("accepted");
    const cancel = { workspaceId, runId: opened.result!.runId! };
    const cancelled = await peer.command("plugin.cancel", cancel);
    expect(cancelled.status).toBe("accepted");
    expect((await peer.plugins!.run(workspaceId, cancel.runId)).status).toBe("cancelled");
    host.agentAccess.revokeSession(peer.agentId);
    await expect(peer.plugins!.run(workspaceId, cancel.runId)).rejects.toThrow();
    await expect(peer.command("plugin.cancel", cancel, cancelled.commandId)).rejects.toThrow();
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
    const { api, workspaceId, client, agent, git, browser, companion } = await fixture({
      pluginScripts: createDarwinScriptRuntime(),
      pluginBun: await prepareBun(),
    });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"], {
      cwd: git,
    });
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: git, encoding: "utf8" }).trim();
    const author = await agent("ask");
    const draftId = (await author.command("plugin.draft.create", { workspaceId, title: "Revision" })).result!.draftId!;
    expect((await api.capabilities()).entries).toContain("host");
    expect((await author.plugins!.capabilities()).capabilities).toContain("host.full");
    const remote = browser();
    const web = await remote.api.capabilities();
    expect(web.entries).toEqual(["builtin", "script"]);
    expect(web.capabilities).not.toContain("host.full");
    expect(web.capabilities).not.toContain("connector.call");
    expect(web.capabilities).not.toContain("tool.invoke");
    const marker = join(git, "started");
    const source = `import {defineHost,schema} from "ramulus";
 import {execFile} from "node:child_process";
 import {promisify} from "node:util";
 import {existsSync,writeFileSync} from "node:fs";
 import {join} from "node:path";
 export const meta={title:"Local version",uses:["host.full"]} as const;
 export const host=defineHost({tools:{
  revision:{input:schema.object({}),output:schema.object({commit:schema.string()}),sample:{commit:"example"}},
  status:{input:schema.object({}),output:schema.string(),sample:"sample"}
 }},
 async ({directory},_options)=>{
  writeFileSync(join(directory,"started"),"yes");
  if(existsSync(join(directory,"reject-load")))throw Error("synthetic factory failure");
  return {tools:{async status(){return "running"},async revision(_input,ctx){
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
      requestedActions: ["revision", "status"],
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
      actionId: "revision",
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
    expect(granted).toMatchObject({ trusted: true, members: [], eligible: expect.arrayContaining([author.agentId]) });
    expect(
      (await client.command("plugin.host.trust", { ...trust, binding: granted.binding, agents: [author.agentId] }))
        .status,
    ).toBe("accepted");
    expect(await agentActions()).toEqual(["revision"]);
    expect((await author.plugins!.describe(workspaceId, draftId, "revision")).systemAccess).toBeUndefined();
    const statusAccess = async () => (await api.describe(workspaceId, draftId, "status")).systemAccess!;
    const denied = async () => {
      const tools = (await author.plugins!.tools(workspaceId)).filter((tool) => tool.installationId === draftId);
      expect(tools.map((tool) => tool.actionId)).toEqual(["revision"]);
      await expect(author.plugins!.describe(workspaceId, draftId, "status")).rejects.toThrow();
      expect((await author.command("plugin.invoke", { ...invoke, actionId: "status" })).status).toBe("rejected");
    };
    await denied();
    const secondary = await statusAccess();
    expect(secondary).toMatchObject({ trusted: true, agents: [] });
    const share = { ...trust, actionId: "status", agents: [author.agentId] };
    expect(
      (await client.command("plugin.host.trust", { ...share, binding: (await refresh()).binding })).error?.code,
    ).toBe("consent_expired");
    expect((await client.command("plugin.host.trust", { ...share, binding: secondary.binding })).status).toBe(
      "accepted",
    );
    expect(await agentActions()).toEqual(["revision", "status"]);
    expect((await refresh()).agents).toEqual([author.agentId]);
    const status = await author.command("plugin.invoke", { ...invoke, actionId: "status" });
    expect(status.status).toBe("accepted");
    await vi.waitFor(
      async () => expect((await author.plugins!.run(workspaceId, status.result!.runId!)).result).toBe("running"),
      { timeout: 10000 },
    );
    expect(
      (await client.command("plugin.host.trust", { ...share, binding: (await statusAccess()).binding, agents: [] }))
        .status,
    ).toBe("accepted");
    await denied();
    expect((await refresh()).agents).toEqual([author.agentId]);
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
    const remoteAgent = await agent("ask", remote.client);
    const remoteSupport = await remoteAgent.plugins!.capabilities();
    expect(remoteSupport.entries).toEqual(["builtin", "script"]);
    expect(remoteSupport.capabilities).not.toContain("host.full");
    const other = await agent("ask");
    const main = companion();
    expect((await main.plugins!.capabilities()).capabilities).toContain("host.full");
    await expect(main.command("plugin.host.trust", trust)).rejects.toThrow();
    expect((await main.command("plugin.invoke", invoke)).status).toBe("rejected");
    const withPeer = await refresh();
    expect(withPeer.eligible).toContain(main.companionId);
    expect(withPeer.eligible).toContain(other.agentId);
    await expect(other.plugins!.describe(workspaceId, draftId, "revision")).rejects.toThrow();
    expect(
      (
        await client.command("plugin.host.trust", {
          ...trust,
          binding: withPeer.binding,
          agents: [author.agentId, other.agentId, remoteAgent.agentId, main.companionId],
        })
      ).status,
    ).toBe("accepted");
    await expect(remoteAgent.plugins!.describe(workspaceId, draftId, "revision")).rejects.toThrow();
    expect((await remoteAgent.command("plugin.invoke", invoke)).status).toBe("rejected");
    expect((await other.plugins!.describe(workspaceId, draftId, "revision")).systemAccess).toBeUndefined();
    const viaPeer = await other.command("plugin.invoke", invoke);
    expect(viaPeer.status).toBe("accepted");
    await vi.waitFor(
      async () => expect((await other.plugins!.run(workspaceId, viaPeer.result!.runId!)).result).toEqual({ commit }),
      { timeout: 10000 },
    );
    const viaCompanion = await main.command("plugin.invoke", invoke);
    expect(viaCompanion.status).toBe("accepted");
    await vi.waitFor(
      async () =>
        expect((await main.plugins!.run(workspaceId, viaCompanion.result!.runId!)).result).toEqual({ commit }),
      { timeout: 10000 },
    );
    expect((await main.command("plugin.invoke", { ...invoke, actionId: "status" })).status).toBe("rejected");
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
    expect((await main.command("plugin.invoke", invoke)).status).toBe("rejected");
    // A known import failure can leave effects. Suspend this approval and
    // all of its Agent grants until the operator explicitly trusts it again.
    const block = join(git, "reject-load");
    writeFileSync(block, "fail");
    unlinkSync(marker);
    const grant = { ...trust, binding: (await refresh()).binding, agents: [author.agentId] };
    expect((await client.command("plugin.host.trust", grant)).status).toBe("accepted");
    const prior = await refresh();
    const failed = await author.command("plugin.invoke", invoke);
    expect(failed.status).toBe("accepted");
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, failed.result!.runId!)).toMatchObject({
          status: "outcome_unknown",
          systemCall: "loading",
        }),
      { timeout: 10000 },
    );
    expect(existsSync(marker)).toBe(true);
    const paused = await refresh();
    expect(paused).toMatchObject({ trusted: false, agents: [], loadFailed: true });
    expect(paused.binding).not.toBe(prior.binding);
    expect(await agentActions()).toBeUndefined();
    unlinkSync(block);
    unlinkSync(marker);
    expect((await client.command("plugin.host.trust", { ...trust, binding: prior.binding })).status).toBe("rejected");
    expect((await client.command("plugin.invoke", invoke)).status).toBe("rejected");
    expect((await author.command("plugin.invoke", invoke)).status).toBe("rejected");
    expect(existsSync(marker)).toBe(false);
    expect((await client.command("plugin.host.trust", { ...trust, binding: paused.binding })).status).toBe("accepted");
    expect(await refresh()).not.toHaveProperty("loadFailed");
    const recovered = await client.command("plugin.invoke", invoke);
    await vi.waitFor(
      async () => expect((await api.run(workspaceId, recovered.result!.runId!)).result).toEqual({ commit }),
      { timeout: 10000 },
    );
    expect(await agentActions()).toBeUndefined();
    expect(
      (await client.command("plugin.disable", { workspaceId, installationId: draftId, expectedGeneration: 1 })).status,
    ).toBe("accepted");
    expect((await client.command("plugin.host.trust", trust)).status).toBe("rejected");
  },
  60000,
);

it.each(["blob", "tree"])(
  "binds an anonymous GitHub review to one import, rejects changed identity and protects rollback (%s)",
  async (kind) => {
    const { pluginSingleSource, pluginDirectorySource, parsePluginGithubLink } = await import("@ramulus/core");
    const path = kind === "tree" ? "demo" : "demo.ts";
    const entry = kind === "tree" ? "plugin.ts" : "demo.ts";
    const hash = async (text: string) => digestOf(text);
    let repositoryId = 401,
      ownerId = 7,
      inconsistent = false;
    const read = vi.fn<import("./source-transfers.ts").ReadPluginGithub>(async (raw) => {
      const ref = parsePluginGithubLink(raw)!;
      const source = `import {defineAction,schema} from "ramulus";
export const meta={title:"Demo",uses:[]};
export const count=defineAction({id:"count",uses:[],input:schema.object({}),output:schema.integer(),run(){return ${inconsistent ? 3 : ref.commit[0]}}});`;
      const bundle =
        ref.kind === "tree"
          ? await pluginDirectorySource(
              ref.name,
              [
                { path: entry, source },
                ...Array.from({ length: 31 }, (_, i) => ({ path: `lib/file${i}.ts`, source: `export const n=${i};` })),
              ],
              hash,
            )
          : await pluginSingleSource(ref.name, source, hash);
      return {
        status: "ready",
        bundle,
        origin: {
          kind: "author",
          repositoryId,
          ownerId,
          repository: ref.repository,
          path,
          commit: ref.commit,
          sourceDigest: bundle.sourceDigest,
        },
      };
    });
    const { workspaceId, api, client, agent, restart } = await fixture({
      pluginScripts: { runtime: "quickjs-wasm-v1", execute: async () => ({ kind: "result", value: 1 }) },
      pluginGithubSource: read,
    });
    const url = (n: number, repo = "demo/public") =>
      `https://github.com/${repo}/${kind}/${String(n).repeat(40)}/${path}`;
    const a = await agent("ask");
    await expect(a.plugins!.prepareGithub(workspaceId, url(1))).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    const prepare = async (n: number, repo?: string) => {
      const issued = Date.now();
      const response = await api.prepareGithub(workspaceId, url(n, repo));
      if (response.status !== "ready") throw Error(response.status);
      expect(response.ticket.expiresAt).toBeGreaterThanOrEqual(issued + 60000);
      expect(response.ticket.expiresAt).toBeLessThanOrEqual(Date.now() + 60000);
      expect(response.ticket.files).toBe(kind === "tree" ? 32 : 1);
      expect(response.origin).toMatchObject({ kind: "author", repositoryId, ownerId, path });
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
    const installed = async () => (await api.details(workspaceId, draftId)).installation;
    const approve = async (revision: number) => {
      await waitForBuild(async () =>
        expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "ready", previewRevision: revision }),
      );
      const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
      const proposal = await client.command("plugin.propose", {
        workspaceId,
        draftId,
        revision,
        digest,
        requestedActions: ["count"],
      });
      expect(proposal.status).toBe("accepted");
      const scope = { workspaceId, digest, expectedGeneration: revision - 1 };
      const prepared = await client.command("plugin.prepare", { ...scope, proposalId: proposal.result!.proposalId! });
      expect(prepared.status).toBe("accepted");
      expect(
        (await client.command("plugin.activate", { ...scope, operationId: prepared.result!.operationId! })).status,
      ).toBe("accepted");
      return digest;
    };
    expect((await api.list(workspaceId)).items.some((i) => i.installationId === draftId)).toBe(false);
    const active = await approve(1);
    expect((await api.details(workspaceId, draftId)).authoring?.update).toEqual({ kind: "author" });
    expect(read).toHaveBeenCalledTimes(1);
    const authorCredit = { kind: "author", repository: "demo/public", adapted: false };
    const listed = async () => (await api.list(workspaceId)).items.find((i) => i.installationId === draftId);
    expect((await listed())?.sourceCredit).toEqual(authorCredit);
    expect((await installed()).sourceCredit).toEqual(authorCredit);
    const installedSource = async () => (await api.details(workspaceId, draftId)).authoring?.installed;
    const original = {
      kind: "author",
      repository: "demo/public",
      path,
      commit: "1".repeat(40),
      sourceDigest: input.sourceDigest,
    };
    expect((await installedSource())?.provenance).toEqual(original);
    const { hostId, dataEpoch } = await api.editingBase(workspaceId, draftId);
    const replace = { draftId, revision: 1, sourceDigest: input.sourceDigest, hostId, dataEpoch };
    const conflict = async (candidate: typeof input, base = replace) => {
      const request = { ...candidate, replace: base };
      const outcome = await client.command("plugin.draft.import", request);
      expect(outcome.error?.code).toBe("draft_conflict");
      expect(await client.command("plugin.draft.import", request, outcome.commandId)).toEqual(outcome);
    };
    repositoryId = 402;
    const rejected = await prepare(2);
    await conflict(rejected);
    repositoryId = 401;
    ownerId = 8;
    await conflict(await prepare(2));
    ownerId = 7;
    await conflict(await prepare(2, "demo/renamed"));
    inconsistent = true;
    await conflict(await prepare(1));
    inconsistent = false;
    expect((await api.draft(workspaceId, draftId)).sourceDigest).toBe(input.sourceDigest);
    // Four settled rejections must not block another review or revive a
    // rejected replacement as an independent import.
    const update = await prepare(2);
    expect((await client.command("plugin.draft.import", rejected)).error?.code).toBe("consent_expired");
    expect((await client.command("plugin.draft.import", { ...update, replace })).status).toBe("accepted");
    expect(await api.draft(workspaceId, draftId)).toMatchObject({
      sourceOrigin: { repositoryId, revision: 2, commit: "2".repeat(40) },
    });
    expect(await installed()).toMatchObject({ generation: 1, digest: active, status: "active" });
    const upgraded = await approve(2);
    expect(upgraded).not.toBe(active);
    const { blobId } = await api.upload(workspaceId, draftId, "export const n=42");
    const edit = await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 2,
      files: [{ path: entry, blobId }],
      deletes: [],
    });
    expect(edit.status).toBe("accepted");
    const local = { ...replace, revision: 3, sourceDigest: edit.result!.sourceDigest! };
    await restart();
    expect((await listed())?.sourceCredit).toEqual(authorCredit);
    expect((await api.drafts(workspaceId)).items.find((i) => i.draftId === draftId)?.sourceCredit).toEqual({
      ...authorCredit,
      adapted: true,
    });
    const rollback = await prepare(1);
    await conflict(rollback, local);
    expect((await api.draft(workspaceId, draftId)).sourceDigest).toBe(local.sourceDigest);
    const reviewed = { ...local, reviewedBaseline: update.sourceDigest };
    const prior = await prepare(1);
    const reads = read.mock.calls.length;
    expect((await client.command("plugin.draft.import", { ...prior, replace: reviewed })).status).toBe("accepted");
    expect(read).toHaveBeenCalledTimes(reads);
    expect(await api.draft(workspaceId, draftId)).toMatchObject({
      sourceDigest: input.sourceDigest,
      sourceOrigin: { kind: "author", repositoryId, ownerId, revision: 4, commit: "1".repeat(40) },
    });
    expect((await api.exportSource(workspaceId, draftId, 3)).sourceDigest).toBe(local.sourceDigest);
    // Restoring an older draft does not silently change the installed generation.
    const secondSource = { ...original, commit: "2".repeat(40), sourceDigest: update.sourceDigest };
    expect((await installedSource())?.provenance).toEqual(secondSource);
    const forked = await client.command("plugin.draft.fork", {
      workspaceId,
      draftId,
      revision: 3,
      title: "My adaptation",
    });
    const copy = await api.draft(workspaceId, forked.result!.draftId!);
    expect(copy.provenance).toEqual(secondSource);
    expect(copy.sourceOrigin).toBeUndefined();
    expect((await api.drafts(workspaceId)).items.find((d) => d.draftId === copy.draftId)?.modifiedSinceImport).toBe(
      true,
    );
    expect(await installed()).toMatchObject({ generation: 2, digest: upgraded, status: "active" });
    const undo = { workspaceId, installationId: draftId, expectedGeneration: 2, generation: 1, digest: active };
    expect((await client.command("plugin.rollback", undo)).status).toBe("accepted");
    expect(await installed()).toMatchObject({
      generation: 3,
      digest: active,
      status: "active",
      sourceCredit: authorCredit,
    });
    expect((await installedSource())?.provenance).toEqual(original);
    expect(read).toHaveBeenCalledTimes(reads);
  },
  30000,
);

it("projects registry copies by owner, verified identity and live draft scope without loading artifacts", async () => {
  const sourceDigest = digestOf("edited");
  const origin = {
    kind: "registry",
    path: "word",
    repository: "ramulus-ai/community-plugins",
    repositoryId: 765,
    ownerId: 321,
    revision: 1,
    commit: "a".repeat(40),
    sourceDigest: digestOf("baseline"),
  };
  const page = {
    registry: {
      format: "ramulus.plugins.registry.v1" as const,
      repositoryId: 765,
      ownerId: 321,
      commit: "b".repeat(40),
      revision: 2,
      entries: [],
    },
    checkedAt: 0,
    status: "offline" as const,
    online: true,
  };
  const list = vi.fn(async () => page);
  const load = vi.fn();
  const execute = vi.fn();
  const { host, api, client, git, workspaceId, browser } = await fixture({
    pluginScripts: { runtime: "quickjs-wasm-v1", execute },
    pluginRegistry: () => ({ list, load, listed: () => false, clear() {} }),
  });
  const path = join(dirname(git), "second");
  mkdirSync(path);
  const other = (await client.command("workspace.add", { projectId: null, path, name: "other" })).result!.workspaceId!;
  const store = host.repo.plugins;
  const owner = "local-operator";
  host.repo.write(() => {
    const save = (draftId: string, changes = {}, author = owner) =>
      store.saveRecord({
        kind: "draft",
        workspace: workspaceId,
        id: draftId,
        owner: author,
        data: {
          workspaceId,
          draftId,
          title: "Word",
          revision: 2,
          sourceDigest,
          sourceOrigin: { ...origin, ...changes },
          registryRevision: 1,
          status: "ready",
          files: [],
          runId: "private",
        },
      });
    save("pd-mine");
    save("pd-scoped");
    store.saveRecord({
      workspace: workspaceId,
      kind: "draftScope",
      id: "pd-scoped",
      owner,
      data: { operator: owner, original: { workspaceId } },
    });
    save("pd-foreign", {}, "agent:another");
    save("pd-foreign-owner", { ownerId: 999 });
    save("pd-foreign-repo", { repositoryId: 999 });
    save("pd-bad-path", { path: "word.ts" });
    save("pd-bad-head", { revision: 3 });
    save("pd-bad-hash", { sourceDigest: "broken" });
    save("pd-permalink", { kind: "author" });
    save("pd-reused-name", { repository: "other/community-plugins" });
  });
  const record = vi.spyOn(store, "record");
  const mine = {
    entryId: "word",
    draftId: "pd-mine",
    title: "Word",
    revision: 2,
    sourceDigest,
    baselineDigest: origin.sourceDigest,
    commit: origin.commit,
  };
  // Suppressed cache after corruption. No source or installation read, and no withdrawal inference.
  expect((await api.registry(other, "local")).local?.copies).toEqual([mine]);
  expect((await api.registry(workspaceId, "local")).local?.copies).toEqual([mine, { ...mine, draftId: "pd-scoped" }]);
  expect(
    record.mock.calls.filter(([, kind]) => ["draft", "draftScope", "source", "build", "program"].includes(kind)),
  ).toEqual([]);
  record.mockRestore();
  page.checkedAt = 12345;
  page.registry.revision = 1;
  expect((await api.registry(other, "local")).local?.copies).toEqual([mine]);
  const paired = browser();
  expect((await paired.api.registry(workspaceId, "local")).local?.copies).toEqual([]);
  expect(page).not.toHaveProperty("local");
  expect(load).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  list.mockImplementationOnce(async () => {
    paired.logout();
    return page;
  });
  await expect(paired.api.registry(workspaceId, "local")).rejects.toThrow();
});

it.each([0, 1])(
  "loads the verified registry and invalidates open reviews on withdrawal (revision %i)",
  async (revision) => {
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
      repositoryId: revision ? 765 : null,
      ownerId: revision ? 321 : null,
      commit: revision ? "a".repeat(40) : null,
      revision,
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
    const { api, workspaceId, client } = await fixture({
      pluginScripts: { runtime: "quickjs-wasm-v1", execute: async () => ({ kind: "result", value: "Example" }) },
      pluginRegistry: () => registry,
    });

    expect((await api.capabilities()).features).toContain("static-registry");
    const page = await api.registry(workspaceId, "local");
    expect(page.local?.copies).toEqual([]);
    expect(page).toMatchObject({
      status: "bundled",
      online: !!revision,
      registry: { revision, entries: [{ id: "word", bundleDigest }] },
    });
    const prepare = () => api.prepareRegistry(workspaceId, { id: "word", bundleDigest, revision });
    const review = await prepare();
    // Cancelling a preview frees only that handle, even for identical source.
    const dismissed = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const { ticket } = await prepare();
      await api.releaseSource(workspaceId, ticket);
      await api.releaseSource(workspaceId, ticket);
      dismissed.push({ workspaceId, handle: ticket.handle, sourceDigest: ticket.sourceDigest });
    }
    for (const stale of dismissed)
      expect((await client.command("plugin.draft.import", stale)).error?.code).toBe("consent_expired");
    expect((await api.drafts(workspaceId)).items).toHaveLength(0);
    expect(review.bundle).toEqual(bundle);
    expect(review.ticket).toMatchObject({ title: "Word", files: 1, sourceDigest: bundle.sourceDigest });
    expect(request).not.toHaveBeenCalled();
    const approval = { workspaceId, handle: review.ticket.handle, sourceDigest: review.ticket.sourceDigest };
    const activate = async (ref: { workspaceId: string; draftId: string; revision: number }) => {
      await waitForBuild(async () => expect((await api.draft(workspaceId, ref.draftId)).status).toBe("ready"));
      const digest = (await api.draft(workspaceId, ref.draftId)).previewDigest!;
      const proposal = await client.command("plugin.propose", { ...ref, digest, requestedActions: ["echo"] });
      const consent = { workspaceId, digest, expectedGeneration: 0 };
      const prepared = await client.command("plugin.prepare", { ...consent, proposalId: proposal.result!.proposalId! });
      expect(
        (await client.command("plugin.activate", { ...consent, operationId: prepared.result!.operationId! })).status,
      ).toBe("accepted");
    };
    const verifyCredit = async (draftId: string) => {
      const credit = {
        kind: "registry",
        repository: "ramulus-ai/community-plugins",
        path: "word.ts",
        ...(revision ? { commit: "a".repeat(40) } : {}),
        attribution: "Authors",
        license: "Apache-2.0",
        sourceDigest: bundle.sourceDigest,
      };
      const draft = await api.draft(workspaceId, draftId);
      expect(draft.provenance).toEqual(credit);
      expect(!!draft.sourceOrigin).toBe(!!revision);
      const fork = await client.command("plugin.draft.fork", { workspaceId, draftId, revision: 1, title: "Copy" });
      const copy = await api.draft(workspaceId, fork.result!.draftId!);
      expect(copy.provenance).toEqual(credit);
      expect(copy.sourceOrigin).toBeUndefined();
      // The fork preserves credit, never the update binding. An unversioned
      // offline import cannot become an update target by title or attribution.
      expect((await api.registry(PLUGIN_HOME, "local")).local?.copies.map((c) => c.draftId)).toEqual(
        revision ? [draftId] : [],
      );
      expect(await api.exportSource(workspaceId, copy.draftId, 1)).not.toHaveProperty("provenance");
      const ref = { workspaceId, draftId: copy.draftId, revision: 1 };
      await activate(ref);
      const installed = await api.details(workspaceId, copy.draftId);
      expect(installed.authoring?.installed?.provenance).toEqual(credit);
      expect(installed.authoring?.update).toBeUndefined();
      expect(installed.retainedCredit).toBeUndefined();
      const snapshot = { kind: "registry", attribution: credit.attribution, adapted: false };
      const listCredit = async () =>
        (await api.list(PLUGIN_HOME)).items.find((i) => i.installationId === copy.draftId)?.sourceCredit;
      expect(installed.installation.sourceCredit).toEqual(snapshot);
      expect((await api.drafts(PLUGIN_HOME)).items.find((i) => i.draftId === copy.draftId)?.sourceCredit).toEqual(
        snapshot,
      );
      expect(await listCredit()).toEqual(snapshot);
      expect((await client.command("plugin.draft.delete", ref)).status).toBe("accepted");
      const retained = await api.details(workspaceId, copy.draftId);
      expect(retained.authoring).toBeUndefined();
      expect(retained.retainedCredit).toEqual({ provenance: credit, adapted: false });
      expect(retained.actionAccess).toEqual([{ id: "echo", required: [], optional: [] }]);
      expect(await listCredit()).toEqual(snapshot);
      await expect(api.exportSource(workspaceId, copy.draftId, 1)).rejects.toThrow();
    };
    if (!revision) {
      const imported = await client.command("plugin.draft.import", approval);
      expect(imported.status).toBe("accepted");
      await verifyCredit(imported.result!.draftId!);
      expect(request).not.toHaveBeenCalled();
      return;
    }

    // A different tab can refresh the registry while confirmation is open.
    const existing = await api.prepareRegistry(workspaceId, { id: "word", bundleDigest, revision });
    const kept = await client.command("plugin.draft.import", { ...approval, handle: existing.ticket.handle });
    expect(kept.status).toBe("accepted");
    const copy = {
      entryId: "word",
      draftId: kept.result!.draftId!,
      title: bundle.title,
      revision: 1,
      sourceDigest: bundle.sourceDigest,
      baselineDigest: bundle.sourceDigest,
      commit: "a".repeat(40),
    };
    const local = await api.registry(PLUGIN_HOME, "local");
    expect(local.local?.copies).toEqual([copy]);
    expect(local.local!.seq).toBeGreaterThan(page.local!.seq);
    await activate({ workspaceId, draftId: copy.draftId, revision: 1 });
    expect((await api.details(PLUGIN_HOME, copy.draftId)).authoring?.update).toEqual({
      kind: "registry",
      entryId: "word",
    });
    expect(request).not.toHaveBeenCalled();
    expect(await api.draft(workspaceId, copy.draftId)).not.toHaveProperty("registryRevision");
    request.mockResolvedValueOnce(
      Response.json({ ...JSON.parse(index), revision: 2, commit: "b".repeat(40), entries: [] }),
    );
    const withdrawn = await api.registry(workspaceId, "refresh");
    expect(withdrawn.registry.entries).toEqual([]);
    expect(withdrawn.local?.copies).toEqual([{ ...copy, removed: true }]);
    expect((await api.registry(PLUGIN_HOME, "local")).local?.copies).toEqual(withdrawn.local?.copies);
    expect((await client.command("plugin.draft.import", approval)).status).toBe("rejected");
    const bundled = await api.registry(workspaceId, "bundled");
    expect(bundled.registry.entries).toEqual([]);
    expect(bundled.local?.copies).toEqual([copy]);
    await verifyCredit(kept.result!.draftId!);
    expect((await api.draft(workspaceId, kept.result!.draftId!)).sourceDigest).toBe(bundle.sourceDigest);
    expect(request).toHaveBeenCalledOnce();
  },
  30000,
);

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
    const stage = async (revision: number, fail = false, target = workspaceId) => {
      const source = `import {defineHost,schema} from "ramulus";
   import {appendFileSync} from "node:fs";
   import {join} from "node:path";
   export const meta={title:"Change",uses:["host.full"]};
   export const host=defineHost({tools:{revision:{input:schema.object({}),output:schema.string(),sample:"example"}}},async({directory,dataDirectory})=>{
     appendFileSync(join(directory,"initializations"),"${revision}");
     ${fail ? 'if(directory)throw Error("init failure");' : ""}
     appendFileSync(join(dataDirectory,"versions"),"${revision}");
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
          workspaceId: target,
          draftId,
          digest,
          revision,
          requestedActions: ["revision"],
        })
      ).result!.proposalId!;
      const { systemReview, expectedGeneration } = await api.proposal(target, proposalId);
      const scope = { workspaceId: target, digest, expectedGeneration };
      if (target === PLUGIN_HOME) expect(systemReview).toBeUndefined();
      else if (expectedGeneration) {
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
    const peer = await agent("ask");
    const trust = {
      workspaceId,
      installationId: draftId,
      actionId: "revision",
      digest: first.digest,
      expectedGeneration: 1,
      binding: (await describe()).binding,
      trusted: true,
      agents: [peer.agentId],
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
    expect((await describe()).agents).toEqual([peer.agentId]);
    const third = await stage(3);
    const cursor = (await peer.plugins!.list(workspaceId)).seq;
    const activated = await client.command("plugin.activate", third);
    expect(activated).toMatchObject({ status: "accepted", result: { generation: "2" } });
    expect(await client.command("plugin.activate", third, activated.commandId)).toEqual(activated);
    expect(await describe()).toMatchObject({ trusted: true, agents: [] });
    expect((await peer.plugins!.changes(workspaceId, cursor)).events).toMatchObject([
      { type: "plugin.access.changed", resourceId: draftId, revision: 2, workspaceId, status: "revoked" },
    ]);
    await invoke(2, 3);
    expect(marker()).toBe("123");
    // Without an execution target the catalog may update the definition,
    // but cannot inspect workspace trust or run the new factory.
    expect((await api.describe(PLUGIN_HOME, draftId, "revision")).systemAccess).toBeUndefined();
    const fourth = await stage(4, false, PLUGIN_HOME);
    expect(await client.command("plugin.activate", fourth)).toMatchObject({
      status: "accepted",
      result: { generation: "3" },
    });
    const access = await describe();
    expect(access.trusted).toBe(false);
    expect(marker()).toBe("123");
    const grant = { ...trust, expectedGeneration: 3, digest: fourth.digest, binding: access.binding, agents: [] };
    expect((await client.command("plugin.host.trust", grant)).status).toBe("accepted");
    await invoke(3, 4);
    // A file-only plugin must still offer deletion. The live generation
    // cannot keep its data or system trust after a Host-wide clear.
    expect((await api.details(PLUGIN_HOME, draftId)).storedBytes).toBe(3);
    const erased = await client.command("plugin.data.delete", {
      workspaceId: PLUGIN_HOME,
      installationId: draftId,
      expectedGeneration: 3,
    });
    expect(erased.status).toBe("accepted");
    expect((await api.details(workspaceId, draftId)).storedBytes).toBe(0);
    expect((await describe()).trusted).toBe(false);
    expect(marker()).toBe("1234");
  },
  60000,
);

it("compares a staged update with the saved preview without sampling, writing or spending the ticket", async () => {
  const { privateDirectory } = await import("../../plugins/private-directory.ts");
  const root = mkdtempSync(join(tmpdir(), "directory-compare-"));
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "ranking.tsx");
  const source = reviewSource("Include tests");
  writeFileSync(path, source);
  const runtime = reviewRuntime();
  const execute = vi.spyOn(runtime, "execute");
  const directory = privateDirectory({ root, name: "Team", sourceId: "eng" });
  const binding = {
    sourceId: "eng",
    name: "Team",
    list: directory.list.bind(directory),
    read: vi.fn(directory.read.bind(directory)),
  };
  const { api, client, workspaceId, browser, agent } = await fixture({
    pluginScripts: runtime,
    pluginDirectory: binding,
  });
  const select = () => api.prepareDirectory(workspaceId, { sourceId: "eng", id: "ranking" });
  const first = await select();
  const original = await client.command("plugin.draft.import", {
    workspaceId,
    handle: first.ticket.handle,
    sourceDigest: first.ticket.sourceDigest,
  });
  const draftId = original.result!.draftId!;
  await waitForBuild(async () => expect((await api.draft(workspaceId, draftId)).previewRevision).toBe(1));
  const draft = await api.draft(workspaceId, draftId);
  const digest = draft.previewDigest!;
  const proposal = await client.command("plugin.propose", {
    workspaceId,
    draftId,
    revision: 1,
    digest,
    requestedActions: ["open"],
  });
  const approval = { workspaceId, digest, expectedGeneration: 0 };
  const op = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
  expect((await client.command("plugin.activate", { ...approval, operationId: op.result!.operationId! })).status).toBe(
    "accepted",
  );
  binding.read.mockClear();
  const updateFrom = async () => (await api.details(PLUGIN_HOME, draftId)).authoring?.update;
  expect(await updateFrom()).toEqual({ kind: "directory" });
  binding.sourceId = "different";
  expect(await updateFrom()).toBeUndefined();
  binding.sourceId = "eng";
  expect(binding.read).not.toHaveBeenCalled();
  execute.mockClear();
  writeFileSync(
    path,
    source +
      `
    import { defineAction, schema } from "ramulus";
    export const count = defineAction({
      id:"count",uses:["workspace.changes.read"],input:schema.object({}),output:schema.integer({min:0}),
      async run(ctx) { return (await ctx.workspace.changes()).files.length; }
    });`,
  );
  const { ticket, bundle } = await select();
  expect(ticket.compareAccess).toBe(true);
  const ref = {
    draftId,
    revision: 1,
    baseDigest: first.ticket.sourceDigest,
    sourceDigest: ticket.sourceDigest,
    handle: ticket.handle,
  };
  await expect(browser().client.plugins!.compareSource(workspaceId, ref)).rejects.toThrow();
  await expect((await agent("ask")).plugins!.compareSource(workspaceId, ref)).rejects.toThrow();
  await expect(api.compareSource(workspaceId, { ...ref, baseDigest: ticket.sourceDigest })).rejects.toThrow();
  await expect(api.compareSource(workspaceId, { ...ref, revision: 2 })).rejects.toThrow();
  const local = await api.prepareSource(workspaceId, JSON.stringify(bundle));
  expect(local.compareAccess).toBeUndefined();
  await expect(api.compareSource(workspaceId, { ...ref, handle: local.handle })).rejects.toThrow();
  await api.releaseSource(workspaceId, local);
  await expect(api.compareSource(workspaceId, ref)).resolves.toEqual({
    draftId,
    revision: 1,
    baseDigest: ref.baseDigest,
    sourceDigest: ref.sourceDigest,
    actions: [{ id: "count", after: { required: ["workspace.changes.read"], optional: [] } }],
  });
  expect(execute).not.toHaveBeenCalled();
  expect(await api.draft(workspaceId, draftId)).toEqual(draft);
  const released = await select();
  const other = { ...ref, handle: released.ticket.handle };
  const inFlight = api.compareSource(workspaceId, other);
  const stopped = expect(inFlight).rejects.toMatchObject({ code: "consent_expired" });
  await api.releaseSource(workspaceId, released.ticket);
  await stopped;
  await expect(api.compareSource(workspaceId, other)).rejects.toThrow();
  const imported = await client.command("plugin.draft.import", {
    workspaceId,
    handle: ticket.handle,
    sourceDigest: ticket.sourceDigest,
  });
  expect(imported.status).toBe("accepted");
  await expect(api.compareSource(workspaceId, ref)).rejects.toThrow();
}, 45000);

it("keeps a private directory local, rechecks the whole tree before import and preserves the reviewed baseline", async () => {
  const { privateDirectory } = await import("../../plugins/private-directory.ts");
  const root = mkdtempSync(join(tmpdir(), "directory-check-"));
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, "word");
  mkdirSync(folder);
  const path = join(folder, "plugin.ts");
  writeFileSync(path, "export const a=1");
  const directory = privateDirectory({ root, name: "Team", sourceId: "eng" });
  const { api, client, workspaceId, agent, browser, host } = await fixture({
    pluginScripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() },
    pluginDirectory: directory,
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
  const changed = await client.command("plugin.draft.import", stale);
  expect(changed.error?.code).toBe("draft_conflict");
  rmSync(join(folder, "added.ts"));
  expect(await client.command("plugin.draft.import", stale, changed.commandId)).toEqual(changed);
  expect((await client.command("plugin.draft.import", stale)).error?.code).toBe("consent_expired");
  writeFileSync(join(folder, "added.ts"), "export {}");
  const valid = await read();
  let release!: () => void;
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch = directory.read.bind(directory);
  const blocked = vi.spyOn(directory, "read").mockImplementationOnce(async (...args) => {
    await delay;
    return fetch(...args);
  });
  const original = client.command("plugin.draft.import", valid);
  try {
    await vi.waitFor(() => expect(blocked).toHaveBeenCalledOnce());
    expect((await client.command("plugin.draft.import", valid)).error?.code).toBe("quota_exceeded");
  } finally {
    release();
    blocked.mockRestore();
  }
  const first = await original;
  expect(first.status).toBe("accepted");
  const draftId = first.result!.draftId!;
  expect((await api.draft(workspaceId, draftId)).sourceOrigin).toMatchObject({ kind: "directory", revision: 1 });
  const fork = await client.command("plugin.draft.fork", { workspaceId, draftId, revision: 1, title: "My team copy" });
  const teamCopy = await api.draft(workspaceId, fork.result!.draftId!);
  expect(teamCopy.sourceOrigin).toBeUndefined();
  expect(teamCopy.provenance).toEqual({
    kind: "directory",
    name: "Team",
    id: "word",
    sourceDigest: valid.sourceDigest,
  });
  const { canSyncPlugin } = await import("@ramulus/core");
  expect(canSyncPlugin(teamCopy)).toBe(false);
  expect(host.repo.plugins.draftSummaries(workspaceId, "local-operator", true)).toHaveLength(0);
  const { hostId, dataEpoch } = await api.editingBase(workspaceId, draftId);
  const replace = { draftId, revision: 1, sourceDigest: valid.sourceDigest, hostId, dataEpoch };
  writeFileSync(path, "export const a=2");
  const update = await read();
  expect((await client.command("plugin.draft.import", { ...update, replace })).status).toBe("accepted");
  expect((await api.draft(workspaceId, draftId)).sourceOrigin).toMatchObject({
    revision: 2,
    sourceDigest: update.sourceDigest,
  });
  const { blobId } = await api.upload(workspaceId, draftId, "export const a=42");
  const edited = await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 2,
    files: [{ path: "plugin.ts", blobId }],
    deletes: [],
  });
  expect(edited.status).toBe("accepted");
  const local = { ...replace, revision: 3, sourceDigest: edited.result!.sourceDigest! };
  writeFileSync(path, "export const a=3");
  for (const replacement of [local, { ...local, reviewedBaseline: valid.sourceDigest }]) {
    const refused = await client.command("plugin.draft.import", { ...(await read()), replace: replacement });
    expect(refused.error?.code).toBe("draft_conflict");
  }
  const copy = await client.command("plugin.draft.import", await read());
  expect(copy.status).toBe("accepted");
  expect(copy.result?.draftId).not.toBe(draftId);
  expect((await api.draft(workspaceId, draftId)).sourceDigest).toBe(local.sourceDigest);
  const twins = (await api.drafts(workspaceId)).items;
  expect(twins.find((item) => item.draftId === draftId)?.modifiedSinceImport).toBe(true);
  expect(twins.find((item) => item.draftId === copy.result?.draftId)?.modifiedSinceImport).toBeUndefined();
  const reviewed = { ...local, reviewedBaseline: update.sourceDigest };
  const next = await read();
  expect((await client.command("plugin.draft.import", { ...next, replace: reviewed })).status).toBe("accepted");
  rmSync(folder, { recursive: true });
  expect((await api.draft(workspaceId, draftId)).sourceOrigin).toMatchObject({
    revision: 4,
    sourceDigest: next.sourceDigest,
  });
  expect((await api.exportSource(workspaceId, draftId, 3)).sourceDigest).toBe(local.sourceDigest);
  expect((await api.drafts(workspaceId)).items.some((item) => item.modifiedSinceImport)).toBe(false);
  expect((await api.list(workspaceId)).items.some((i) => i.installationId === draftId)).toBe(false);
}, 30000);

it("recovers a lost private repository creation by binding the discovered repo after restart", async () => {
  const account = { login: "example", id: 91 };
  const repository = { id: 44, name: "ramulus-plugins", branch: "main" };
  const create = vi.fn((check: () => void) => {
    check();
    throw Error("reply lost");
  });
  const { api, client, workspaceId, restart } = await fixture({
    pluginPersonalGithub: async () => ({
      account,
      confirmCredential: async () => undefined,
      create,
      async repositories() {
        return { repositories: create.mock.calls.length ? [repository] : [], more: false };
      },
      async open() {
        return {
          head: "a".repeat(40),
          current: true,
          entries: [],
          history: async () => ({ cursor: { tip: "a".repeat(40), page: 1 }, history: [], more: false }),
          read: async () => undefined,
        };
      },
      async commit() {
        throw Error("unexpected upload");
      },
    }),
    pluginScripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() },
  });
  const attempt = () =>
    client.command("plugin.sync", { workspaceId, decision: { type: "create", account } }, "private-create-attempt-001");
  const receipt = await attempt();
  expect(receipt.error?.code).toBe("outcome_unknown");
  await restart();
  expect(await attempt()).toEqual(receipt);
  expect(await api.personalSync(workspaceId, { type: "status" })).toMatchObject({ binding: null, links: [] });
  expect(await api.personalSync(workspaceId, { type: "account" })).toMatchObject({
    account,
    repositories: [repository],
  });
  const bound = await client.command("plugin.sync", { workspaceId, decision: { type: "bind", account, repository } });
  expect(bound.status).toBe("accepted");
  expect(create).toHaveBeenCalledOnce();
});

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
  let holdRead: ((signal: AbortSignal) => Promise<void>) | undefined;
  const connector = vi.fn<import("./sync-port.ts").PersonalGithub>(async (signal) => ({
    account: user,
    confirmCredential: async () => undefined,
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
        current: at === commit,
        entries: [...history.get(at)!.keys()],
        async history(cursor = { tip: commit, page: 1 }) {
          const keys = [...history.keys()].reverse();
          const start = keys.indexOf(cursor.tip) + (cursor.page - 1) * 30;
          return {
            cursor,
            history: keys.slice(start, start + 30).map((key) => ({ commit: key })),
            more: keys.length > start + 30,
          };
        },
        async read(id) {
          await holdRead?.(signal);
          const remote = history.get(at)!.get(id);
          return remote && { remote, remoteKind: remote.files.length > 1 ? "directory" : "file" };
        },
      };
    },
    async commit(_repo, expected, items, check) {
      expect(expected).toBe(commit);
      check();
      const next = new Map(current());
      for (const item of items) if (item.action === "push") next.set(item.id, item.local!);
      writes++;
      commit = String(writes).repeat(40).slice(0, 40);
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
  const other = await first.save(await example("other", 2));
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
      {
        path: "plugin.lock.json",
        source: JSON.stringify({ format: 1, sdkMajor: 1, compiler: "6.0.3", target: "ES2022", packages: [] }),
      },
    ],
    hash,
  );
  await first.save(next, word);
  const stale = await first.compare([word]);
  history.set("e".repeat(40), new Map(current()));
  commit = "e".repeat(40);
  const pinned = { tip: snapshot, page: 1 };
  expect(await first.query({ type: "browse", bindingId: first.bindingId, cursor: pinned })).toMatchObject({
    commit: snapshot,
    cursor: pinned,
    history: [{ commit: snapshot }, { commit: "a".repeat(40) }],
    more: false,
  });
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
  expect((await second.compare([historical])).items[0]?.action).toBe("conflict");
  const copy = await restore(commit);
  expect(await second.api.exportSource(second.workspaceId, copy, 1)).toEqual(next);
  expect((await second.api.draft(second.workspaceId, copy)).provenance).toEqual({
    kind: "sync",
    sourceDigest: next.sourceDigest,
  });
  expect((await first.api.draft(first.workspaceId, word)).provenance).toBeUndefined();
  expect(await second.status()).toMatchObject({ links: [] });
  // A new Host can edit immediately, without first confirming an unchanged sync.
  await second.save(await example("word", 3), copy);
  await second.restart();
  // Only a selected tip restore can claim the original path. A same-name
  // historical copy cannot steal its base by being checked first.
  expect((await second.compare([historical])).items[0]).toMatchObject({ id: "word", action: "conflict" });
  const together = await second.compare([historical, copy]);
  const alternate = together.items[0]!.id;
  expect(alternate).toMatch(/^word-[a-f0-9]{10}$/);
  expect(together.items).toMatchObject([
    { draftId: historical, id: alternate, action: "push" },
    { draftId: copy, id: "word", action: "push" },
  ]);
  expect((await second.compare([copy, historical])).items).toMatchObject([
    { draftId: copy, id: "word", action: "push" },
    { draftId: historical, id: alternate, action: "push" },
  ]);
  const edited = await second.compare([copy]);
  expect(edited.items[0]).toMatchObject({ id: "word", action: "push" });
  expect(await second.status()).toMatchObject({ links: [] });
  expect(writes).toBe(2);
  expect((await second.apply(edited.handle)).status).toBe("accepted");
  expect(await second.status()).toMatchObject({ links: [{ draftId: copy, id: "word" }] });
  const pull = await first.compare([word]);
  expect(pull.items[0]?.action).toBe("pull");
  expect((await first.apply(pull.handle)).status).toBe("accepted");
  const pulled = await first.api.draft(first.workspaceId, word);
  expect(pulled.files).toHaveLength(1);
  expect(pulled.provenance).toEqual({ kind: "sync", sourceDigest: pulled.sourceDigest });
  await first.save(await example("word", 4), word);
  await second.save(await example("word", 5), copy);
  expect((await second.apply((await second.compare([copy])).handle)).status).toBe("accepted");
  const conflict = await first.compare([word, other]);
  expect(conflict.items.map((item) => item.action)).toEqual(["conflict", "push"]);
  expect((await first.apply(conflict.handle)).status).toBe("rejected");
  expect(current().has("other")).toBe(false);
  // Recover exactly the version compared, even if the other Host keeps editing.
  await second.save(await example("word", 6), copy);
  expect((await second.apply((await second.compare([copy])).handle)).status).toBe("accepted");
  const recovery = await first.query({
    type: "restore",
    id: "word",
    commit: conflict.commit,
    bindingId: first.bindingId,
  });
  if (recovery.type !== "review") throw Error();
  expect(recovery.items.map((item) => item.action)).toEqual(["copy"]);
  const recovered = await first.apply(recovery.handle);
  expect(recovered.status).toBe("accepted");
  const independent = recovered.result!.draftId!;
  expect(independent).not.toBe(word);
  await first.restart();
  expect((await first.api.draft(first.workspaceId, independent)).sourceDigest).toBe(
    (await example("word", 5)).sourceDigest,
  );
  expect((await first.api.draft(first.workspaceId, word)).sourceDigest).toBe((await example("word", 4)).sourceDigest);
  expect(current().get("word")?.sourceDigest).toBe((await example("word", 6)).sourceDigest);
  expect(await first.status()).toMatchObject({ links: [{ draftId: word }] });
  expect((await first.api.list(first.workspaceId)).items.map((i) => i.installationId)).toEqual([builtinRankingId]);
  expect(writes).toBe(5);
  privateRepo = false;
  await expect(first.compare([word])).rejects.toThrow();
  privateRepo = true;
  user = { ...account, id: 32 };
  await expect(first.compare([word])).rejects.toThrow();
  user = account;
  let notify!: (signal: AbortSignal) => void;
  const reading = new Promise<AbortSignal>((resolve) => {
    notify = resolve;
  });
  holdRead = async (signal) => {
    notify(signal);
    await new Promise<void>((_, reject) =>
      signal.addEventListener("abort", () => reject(Error("cancelled")), { once: true }),
    );
  };
  const interrupted = expect(first.compare([word])).rejects.toThrow();
  const signal = await reading;
  expect((await first.decide({ type: "stop", bindingId: first.bindingId, draftId: word })).status).toBe("accepted");
  expect(signal.aborted).toBe(true);
  await interrupted;
  holdRead = undefined;
  expect(await first.status()).toMatchObject({ links: [] });
  // New selections share one commit. Editing a stopped draft never adds it back.
  await first.save(await example("word", 7), word);
  const third = await first.save(await example("third", 1));
  const batch = await first.compare([other, third]);
  expect(batch.items.map((item) => item.action)).toEqual(["push", "push"]);
  expect((await first.apply(batch.handle)).status).toBe("accepted");
  expect([...current().keys()]).toEqual(["word", "other", "third"]);
  expect(current().get("word")?.sourceDigest).toBe((await example("word", 6)).sourceDigest);
  // An external deletion is never propagated to local data or silently recreated.
  history.set("f".repeat(40), new Map(current()));
  commit = "f".repeat(40);
  current().delete("third");
  const removed = await first.compare([third]);
  expect(removed.items[0]?.action).toBe("removed");
  expect((await first.apply(removed.handle)).status).toBe("rejected");
  expect((await first.api.draft(first.workspaceId, third)).revision).toBe(1);
  expect(current().has("third")).toBe(false);
  // Separate copies of one single-file template keep independent remote names.
  // A lost first upload must reconnect to the same files, even in reverse order.
  const duplicate = await first.save(await example("other", 3));
  const extra = await first.save(await example("other", 4));
  const copies = await first.compare([duplicate, extra]);
  const [left, right] = copies.items.map((i) => i.id) as [string, string];
  expect(new Set(["other", left, right]).size).toBe(3);
  expect(copies.items.map((i) => i.action)).toEqual(["push", "push"]);
  expect(copies.items[0]?.local?.files[0]?.path).toBe(`${left}.ts`);
  lost = true;
  expect((await first.apply(copies.handle)).error?.code).toBe("outcome_unknown");
  lost = false;
  await first.restart();
  const retry = await first.compare([extra, duplicate]);
  expect(retry.items.map((i) => [i.id, i.action])).toEqual([
    [right, "same"],
    [left, "same"],
  ]);
  expect((await first.apply(retry.handle)).status).toBe("accepted");
  expect(writes).toBe(7);
  await first.save(await example("other", 5), extra);
  expect((await first.apply((await first.compare([extra])).handle)).status).toBe("accepted");
  expect(current().get(right)?.sourceDigest).toBe((await example(right, 5)).sourceDigest);
  expect(current().get("other")?.sourceDigest).toBe((await example("other", 2)).sourceDigest);
  const restored = await second.query({ type: "restore", id: left, bindingId: second.bindingId, commit });
  if (restored.type !== "review") throw Error();
  const restoredId = (await second.apply(restored.handle)).result!.draftId!;
  const reuse = await second.compare([restoredId]);
  expect(reuse.items[0]?.action).toBe("same");
  expect((await second.apply(reuse.handle)).status).toBe("accepted");
  await second.save(await example(left, 6), restoredId);
  expect((await second.apply((await second.compare([restoredId])).handle)).status).toBe("accepted");
  const incoming = await first.compare([duplicate]);
  expect(incoming.items[0]).toMatchObject({ id: left, action: "pull" });
  expect((await first.apply(incoming.handle)).status).toBe("accepted");
  expect(await first.api.exportSource(first.workspaceId, duplicate, 2)).toEqual(await example("other", 6));
  expect((await first.compare([duplicate, extra, other])).items.map((i) => i.action)).toEqual(["same", "same", "same"]);
  expect((await first.decide({ type: "stop", bindingId: first.bindingId, draftId: duplicate })).status).toBe(
    "accepted",
  );
  expect((await first.compare([duplicate])).items[0]).toMatchObject({ id: left, action: "same" });
  const pending = await first.compare([other]);
  expect((await first.decide({ type: "disconnect", bindingId: first.bindingId })).status).toBe("accepted");
  expect((await first.apply(pending.handle)).status).toBe("rejected");
  await first.restart();
  expect(await first.status()).toMatchObject({ binding: null, links: [] });
  expect((await first.api.draft(first.workspaceId, word)).revision).toBe(5);
  expect((await first.api.draft(first.workspaceId, independent)).revision).toBe(1);
  expect(current().has("word")).toBe(true);
  // Stopping drops the base. A fresh restore cannot overwrite a later remote edit.
  expect((await second.decide({ type: "stop", bindingId: second.bindingId, draftId: copy })).status).toBe("accepted");
  await second.save(await example("word", 7), copy);
  expect((await second.compare([copy])).items[0]?.action).toBe("conflict");
  const fresh = await restore(commit);
  await second.save(await example("word", 8), fresh);
  const prepared = await second.compare([fresh]);
  expect(prepared.items[0]?.action).toBe("push");
  history.set("b".repeat(40), new Map(current()));
  commit = "b".repeat(40);
  current().set("word", await example("word", 9));
  expect((await second.apply(prepared.handle)).status).toBe("rejected");
  expect((await second.compare([fresh])).items[0]?.action).toBe("conflict");
  expect(writes).toBe(9);

  // Two tip restores share the same base. If GitHub committed the alternate
  // but the receipt was lost, retrying just that draft must keep its path.
  const twins = [await restore(commit), await restore(commit)].sort();
  const twin = twins[1]!;
  await second.save(await example("word", 10), twin);
  const both = await second.compare(twins);
  const twinId = both.items[1]!.id;
  expect(twinId).toMatch(/^word-[a-f0-9]{10}$/);
  expect(both.items).toMatchObject([
    { id: "word", action: "same" },
    { id: twinId, action: "push" },
  ]);
  lost = true;
  expect((await second.apply(both.handle)).error?.code).toBe("outcome_unknown");
  lost = false;
  await second.restart();
  const onlyTwin = await second.compare([twin]);
  expect(onlyTwin.items[0]).toMatchObject({ id: twinId, action: "same" });
  await second.save(await example("renamed", 10), twin);
  const renamedTwin = await second.compare([twin]);
  expect(renamedTwin.items[0]).toMatchObject({ id: twinId, action: "same" });
  expect((await second.apply(renamedTwin.handle)).status).toBe("accepted");
  expect(current().get("word")?.sourceDigest).toBe((await example("word", 9)).sourceDigest);

  // A repository file named plugin.ts is still a single file. Pulling
  // content should preserve the name the user gave their local copy.
  history.set("d".repeat(40), new Map(current()));
  commit = "d".repeat(40);
  current().set("plugin", await example("plugin", 1));
  const aliasReview = await second.query({ type: "restore", id: "plugin", bindingId: second.bindingId, commit });
  if (aliasReview.type !== "review") throw Error();
  const alias = (await second.apply(aliasReview.handle)).result!.draftId!;
  await second.save(await example("alias", 1), alias);
  const linkAlias = await second.compare([alias]);
  expect(linkAlias.items[0]).toMatchObject({ id: "plugin", action: "same" });
  expect((await second.apply(linkAlias.handle)).status).toBe("accepted");
  history.set("c".repeat(40), new Map(current()));
  commit = "c".repeat(40);
  current().set("plugin", await example("plugin", 2));
  const pullAlias = await second.compare([alias]);
  expect(pullAlias.items[0]).toMatchObject({ id: "plugin", action: "pull" });
  expect((await second.apply(pullAlias.handle)).status).toBe("accepted");
  expect((await second.api.draft(second.workspaceId, alias)).files.map((f) => f.path)).toEqual(["alias.ts"]);
  expect((await second.compare([alias])).items[0]?.action).toBe("same");
  expect((await second.decide({ type: "disconnect", bindingId: second.bindingId })).status).toBe("accepted");
  expect(await second.status()).toMatchObject({ binding: null, links: [] });
  expect(writes).toBe(10);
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
  writeFileSync(path+".pid",String(process.pid));
  appendFileSync(path,"start ");
  if (!existsSync(path+".pulse")) {
    while (!existsSync(path+".pulse") && !ctx.signal.aborted) await Bun.sleep(10);
    ctx.progress(1,2);
  }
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
          actionId: "listen",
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
          actionId: "listen",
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
    const workerPid = () => Number(readFileSync(`${path}.pid`, "utf8"));
    const current = (await description()).service!;
    expect(current).toMatchObject({ state: "running", runId, worker: { pid: workerPid() } });
    expect(current.worker!.lastActivityAt).toBeLessThanOrEqual(Date.now());
    writeFileSync(`${path}.pulse`, "go");
    await vi.waitFor(async () => expect((await api.run(workspaceId, runId)).progress?.completed).toBe(1));
    expect((await description()).service!.worker!.lastActivityAt).toBeGreaterThan(current.worker!.lastActivityAt);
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
    expect(resumed.worker?.pid).toBe(workerPid());
    expect(resumed.worker?.pid).not.toBe(lease.worker?.pid);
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
  "requires a fresh local program review when a registry update redirects an existing action",
  async () => {
    const { pluginSingleSource, pluginRepository } = await import("@ramulus/core");
    const { readOperations } = await import("../../plugins/registered-operations.ts");
    const options: Partial<HostOptions> = {
      pluginScripts: createDarwinScriptRuntime(),
      pluginRegistry: () => ({
        listed: () => true,
        list: vi.fn(),
        clear: vi.fn(),
        async load({ revision, id, bundleDigest }) {
          const name = revision === 1 ? "first" : "second";
          const source = `import {defineOperation} from "ramulus";
export const meta={title:"Check",uses:["tool.invoke"]};
export const check=defineOperation({id:"check",opRef:"${name}",capability:"tool.invoke",sample:false});`;
          const bundle = await pluginSingleSource("check.ts", source, async (text) => digestOf(text));
          return {
            bundle,
            entry: {
              id,
              path: "check.ts",
              attribution: "Example",
              license: "MIT",
              sourceDigest: bundle.sourceDigest,
              bundleDigest,
            },
            origin: {
              kind: "registry",
              repository: pluginRepository,
              repositoryId: 1,
              ownerId: 2,
              path: id,
              commit: String(revision).repeat(40),
              sourceDigest: bundle.sourceDigest,
            },
          };
        },
      }),
    };
    const { git, api, workspaceId, client, browser, restart } = await fixture(options);
    const directory = realpathSync(git);
    const file = join(dirname(directory), "checks.json");
    const program = (id: string, path: string) => ({
      id,
      directory,
      kind: "program",
      program: path,
      args: [id],
      sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
    });
    // Review the first target only. macOS may terminate a staged system image
    // even with a valid signature. The second target exercises the verified positive case.
    const operations = [program("first", "/usr/bin/false"), program("second", "/usr/bin/true")];
    writeFileSync(file, JSON.stringify({ operations }), { mode: 0o600 });
    options.pluginOperations = await readOperations(file);
    const run = vi.spyOn(options.pluginOperations, "run");
    await restart();
    const install = async (revision: number, previous?: string) => {
      const { ticket } = await api.prepareRegistry(workspaceId, {
        revision,
        id: "check",
        bundleDigest: digestOf(String(revision)),
      });
      const replace = previous ? await api.editingBase(workspaceId, previous) : undefined;
      if (replace) expect(replace.sourceDigest).toBeDefined();
      const imported = await client.command("plugin.draft.import", {
        workspaceId,
        sourceDigest: ticket.sourceDigest,
        handle: ticket.handle,
        ...(replace
          ? {
              replace: {
                draftId: replace.draftId,
                revision: replace.revision,
                hostId: replace.hostId,
                dataEpoch: replace.dataEpoch,
                sourceDigest: replace.sourceDigest!,
              },
            }
          : {}),
      });
      expect(imported.status).toBe("accepted");
      const draftId = imported.result!.draftId!;
      if (previous) expect(draftId).toBe(previous);
      await waitForBuild(async () =>
        expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "ready", previewRevision: revision }),
      );
      const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
      const proposal = await client.command("plugin.propose", {
        workspaceId,
        draftId,
        revision,
        digest,
        requestedActions: ["check"],
      });
      const base = { workspaceId, digest, expectedGeneration: revision - 1 };
      const prepare = await client.command("plugin.prepare", { ...base, proposalId: proposal.result!.proposalId! });
      expect(prepare.status).toBe("accepted");
      const activated = await client.command("plugin.activate", { ...base, operationId: prepare.result!.operationId! });
      expect(activated.status).toBe("accepted");
      return { workspaceId, installationId: draftId, digest, expectedGeneration: revision, actionId: "check" };
    };
    const first = await install(1);
    const describe = async () => (await api.describe(workspaceId, first.installationId, "check")).operation!;
    const prior = await describe();
    expect(prior.target).toMatchObject({ kind: "program", program: "/usr/bin/false", args: ["first"] });
    const next = await install(2, first.installationId);
    for (const target of [first, next]) {
      const stale = await client.command("plugin.operation.run", { ...target, handle: prior.handle });
      expect(stale.status).toBe("rejected");
    }
    const current = await describe();
    expect(current.target).toMatchObject({ kind: "program", program: "/usr/bin/true", args: ["second"] });
    const command = { ...next, handle: current.handle };
    expect((await browser().client.command("plugin.operation.run", command)).status).toBe("rejected");
    expect(run).not.toHaveBeenCalled();
    const receipt = await client.command("plugin.operation.run", command);
    expect(receipt.status).toBe("accepted");
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(await run.mock.results[0]?.value).toBe(true);
    await vi.waitFor(
      async () =>
        expect(await api.run(workspaceId, receipt.result!.runId!)).toMatchObject({ status: "succeeded", result: true }),
      { timeout: 5000 },
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1]).toBe("second");

    // Once dispatch has started, losing the exit status cannot justify another execution.
    run.mockImplementationOnce(async (_directory, _id, _signal, dispatch) => {
      dispatch();
      throw Error("interrupted");
    });
    const interrupted = { ...next, handle: (await describe()).handle };
    const accepted = await client.command("plugin.operation.run", interrupted);
    expect(accepted.status).toBe("accepted");
    await vi.waitFor(async () =>
      expect(await api.run(workspaceId, accepted.result!.runId!)).toMatchObject({ status: "outcome_unknown" }),
    );
    expect(await client.command("plugin.operation.run", interrupted, accepted.commandId)).toEqual(accepted);
    expect((await client.command("plugin.operation.run", interrupted)).status).toBe("rejected");
    expect(run).toHaveBeenCalledTimes(2);
  },
  40000,
);

it("binds browser and window measurements to a local one-shot choice and keeps the result private", async () => {
  type Measurements = import("./operations.ts").PluginMeasurements;
  let now = Date.now();
  const browserTarget = {
    kind: "browser" as const,
    targetId: "session-1",
    label: "Browser 1",
    revision: digestOf("private document revision"),
  };
  const other = { ...browserTarget, targetId: "session-2", label: "Browser 2", revision: digestOf("second document") };
  const windowTarget = {
    kind: "window" as const,
    targetId: "window-2",
    label: "Window 2",
    revision: digestOf("private window revision"),
  };
  let current = browserTarget.revision;
  const targets = vi.fn<Measurements["targets"]>(async (_workspace, kind, signal) => {
    signal.throwIfAborted();
    return kind === "browser"
      ? [other, { ...browserTarget, revision: current }, browserTarget, windowTarget]
      : [{ ...windowTarget }];
  });
  const read = vi.fn((dimension: "width" | "height") => (dimension === "width" ? 1441 : 821));
  const measure = vi.fn<Measurements["measure"]>(async (_workspace, target, dimension, signal, check) => {
    signal.throwIfAborted();
    check();
    // A session can navigate while keeping its public ID and label.
    if (target.kind === "browser" && target.revision !== current) throw Error("scope_changed");
    return read(dimension);
  });
  const execute = vi.fn<PluginScriptRuntime["execute"]>(async () => {
    throw Error("A measurement must never enter the guest");
  });
  const { client, api, agent, browser, host, workspaceId } = await fixture({
    runtime: { now: () => now },
    pluginScripts: { runtime: "quickjs-wasm-v1", execute },
    pluginMeasurements: { available: () => true, targets, measure },
  });
  const source = `import {defineOperation} from "ramulus";
export const meta={title:"Sizes",uses:["browser.session","computer.window"]};
export const page=defineOperation({id:"page",opRef:"width",capability:"browser.session",sample:1280});
export const app=defineOperation({id:"app",opRef:"height",capability:"computer.window",sample:800});`;
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Sizes" })).result!.draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, source);
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.ts", blobId }],
    deletes: [],
  });
  await waitForBuild(async () => expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "ready" }));
  const draft = await api.draft(workspaceId, draftId);
  expect(await api.run(workspaceId, draft.runId!)).toMatchObject({ mode: "sample", result: 1280 });
  const digest = draft.previewDigest!;
  const proposal = await client.command("plugin.propose", {
    workspaceId,
    draftId,
    revision: 1,
    digest,
    requestedActions: ["page", "app"],
  });
  const base = { workspaceId, digest, expectedGeneration: 0 };
  const prepare = await client.command("plugin.prepare", { ...base, proposalId: proposal.result!.proposalId! });
  expect((await client.command("plugin.activate", { ...base, operationId: prepare.result!.operationId! })).status).toBe(
    "accepted",
  );
  const installed = { workspaceId, installationId: draftId };
  const paired = browser();
  const peer = await agent("ask");
  const choose = async (actionId: string) => {
    const rows = await api.measureTargets(workspaceId, draftId, actionId);
    const { kind, label, targetId } = actionId === "page" ? browserTarget : windowTarget;
    const dimension = actionId === "page" ? "width" : "height";
    const shared = { kind, dimension, handle: expect.any(String), expiresAt: now + 30000 };
    expect(rows).toEqual([
      ...(kind === "browser" ? [{ ...shared, label: other.label, targetId: other.targetId }] : []),
      { ...shared, label, targetId },
    ]);
    return rows.map(({ handle }) => ({ ...installed, actionId, digest, expectedGeneration: 1, handle }));
  };
  const invoke = (command: Awaited<ReturnType<typeof choose>>[number]) =>
    client.command("plugin.operation.run", command);
  await expect(peer.plugins!.measureTargets(workspaceId, draftId, "page")).rejects.toThrow();
  await expect(paired.api.measureTargets(workspaceId, draftId, "app")).rejects.toThrow();
  const local = (await api.capabilities()).capabilities;
  const remote = (await paired.api.capabilities()).capabilities;
  for (const capability of ["browser.session", "computer.window"]) {
    expect(local).toContain(capability);
    expect(remote).not.toContain(capability);
  }
  const direct = { ...installed, actionId: "page", generation: 1, input: {}, resourceRefs: [] };
  expect((await client.command("plugin.invoke", direct)).status).toBe("rejected");
  expect(targets).not.toHaveBeenCalled();
  expect(measure).not.toHaveBeenCalled();

  const choices = await choose("page");
  const page = choices[1]!;
  expect(page.handle).not.toBe(choices[0]!.handle);
  expect(targets).toHaveBeenCalledWith(workspaceId, "browser", expect.any(AbortSignal));
  await expect(peer.command("plugin.operation.run", page)).rejects.toThrow();
  expect((await paired.client.command("plugin.operation.run", page)).status).toBe("rejected");
  for (const changed of [{ actionId: "app" }, { expectedGeneration: 2 }, { digest: digestOf("different") }])
    expect((await invoke({ ...page, ...changed })).status).toBe("rejected");
  expect(measure).not.toHaveBeenCalled();

  const receipt = await invoke(page);
  expect(receipt.status).toBe("accepted");
  expect(await client.command("plugin.operation.run", page, receipt.commandId)).toEqual(receipt);
  expect((await invoke(page)).status).toBe("rejected");
  expect((await invoke(choices[0]!)).status).toBe("rejected");
  const runId = receipt.result!.runId!;
  await vi.waitFor(async () =>
    expect(await api.run(workspaceId, runId)).toMatchObject({ mode: "read", status: "succeeded", result: 1441 }),
  );
  expect(measure).toHaveBeenCalledOnce();
  expect(measure.mock.calls.at(-1)?.slice(0, 3)).toEqual([workspaceId, browserTarget, "width"]);
  await expect(paired.api.run(workspaceId, runId)).rejects.toThrow();
  await expect(peer.plugins!.run(workspaceId, runId)).rejects.toThrow();
  const stored = host.repo.plugins.record(workspaceId, "run", runId)!;
  expect(stored.data).not.toHaveProperty("result");
  const serialized = JSON.stringify([receipt, stored, await api.run(workspaceId, runId)]);
  for (const secret of [page.handle, browserTarget.targetId, browserTarget.label, browserTarget.revision])
    expect(serialized).not.toContain(secret);

  const app = (await choose("app"))[0]!;
  const result = await invoke(app);
  expect(result.status).toBe("accepted");
  await vi.waitFor(async () =>
    expect(await api.run(workspaceId, result.result!.runId!)).toMatchObject({ status: "succeeded", result: 821 }),
  );
  expect(measure.mock.calls.at(-1)?.slice(0, 3)).toEqual([workspaceId, windowTarget, "height"]);

  const expired = (await choose("app"))[0]!;
  now += 30000;
  expect((await invoke(expired)).status).toBe("rejected");
  const stale = (await choose("page"))[1]!;
  for (const enabled of [true, false])
    expect(
      (await client.command("plugin.safeMode", { workspaceId, expectedRevision: enabled ? 0 : 1, enabled })).status,
    ).toBe("accepted");
  expect((await invoke(stale)).status).toBe("rejected");
  expect(measure).toHaveBeenCalledTimes(2);

  const failsWithoutResult = async (command: typeof page) => {
    const rejected = await invoke(command);
    expect(rejected.status).toBe("accepted");
    await vi.waitFor(async () => {
      const run = await api.run(workspaceId, rejected.result!.runId!);
      expect(run.status).toBe("failed");
      expect(run.result).toBeUndefined();
    });
    expect((await invoke(command)).status).toBe("rejected");
  };
  const moved = (await choose("page"))[1]!;
  current = digestOf("navigated");
  await failsWithoutResult(moved);
  expect(measure.mock.calls.at(-1)?.slice(0, 3)).toEqual([workspaceId, browserTarget, "width"]);
  // A result that arrives after its authorization expires must be discarded.
  measure.mockImplementationOnce(async (_workspace, _target, _dimension, _signal, check) => {
    check();
    now += 30000;
    return 9999;
  });
  await failsWithoutResult((await choose("app"))[0]!);
  expect(read.mock.calls).toEqual([["width"], ["height"]]);
  expect(execute).not.toHaveBeenCalled();
}, 30000);

it.runIf(supportsDarwinRuntime()).each(["connector.call", "network.request"] as const)(
  "confirms each registered operation once without granting runtime access to its author (%s)",
  async (capability) => {
    const external = capability === "network.request";
    const run = vi.fn(async (_directory: string, _id: string, signal: AbortSignal, dispatch: () => void) => {
      signal.throwIfAborted();
      dispatch();
      return true;
    });
    const options: Partial<HostOptions> = {
      pluginScripts: createDarwinScriptRuntime(),
      pluginOperations: {
        publicReads: external,
        lookup: (_dir, id) =>
          id !== "health"
            ? undefined
            : external
              ? {
                  kind: "json",
                  network: "public",
                  url: "https://api.example.org/status",
                  field: ["active"],
                  output: "boolean",
                }
              : { kind: "health", url: "http://127.0.0.1:5001/status" },
        run,
      },
    };
    const { api, client, workspaceId, agent, browser, restart } = await fixture(options);
    const author = await agent("ask");
    const source = `import {defineOperation,defineAction,schema} from "ramulus";
 export const meta={title:"Health",uses:["${capability}"]};
 export const health=defineOperation({id:"probe",opRef:"health",capability:"${capability}",sample:false});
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
    expect(review.target.kind).toBe(external ? "json" : "health");
    expect((await api.capabilities()).capabilities.includes("network.request")).toBe(external);
    expect((await browser().api.capabilities()).capabilities).not.toContain(capability);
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

it.runIf(supportsDarwinRuntime())(
  "binds workspace batches to a reviewed run, consumes approval once and keeps file contents out of receipts",
  async () => {
    const { client, api, workspaceId, git, host, agent, restart } = await fixture({
      pluginScripts: createDarwinScriptRuntime(),
    });
    const source = `import {defineAction,schema} from "ramulus";
    export const meta={title:"Batch plan",uses:["workspace.files.read","workspace.files.write"]};
    export const plan=defineAction({
      id:"plan",uses:["workspace.files.read","workspace.files.write"],input:schema.object({}),
      output:schema.object({ok:schema.boolean()}),
      async run(ctx){
        const file=await ctx.workspace.file();
        ctx.workspace.plan([
          {type:"create",path:"generated.ts",kind:"file",text:"private-batch-body"},
          {type:"replace",path:file.path,text:file.text.toUpperCase(),expectedVersion:file.version},
          {type:"rename",from:"generated.ts",to:"renamed.ts"}
        ]);
        return {ok:true};
      }
    });`;
    const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Batch plan" })).result!
      .draftId!;
    const { blobId } = await api.upload(workspaceId, draftId, source);
    await client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.ts", blobId }],
      deletes: [],
    });
    await waitForBuild(async () => {
      const { status, diagnostic } = await api.draft(workspaceId, draftId);
      expect({ status, diagnostic }).toEqual({ status: "ready", diagnostic: undefined });
    });
    const draft = await api.draft(workspaceId, draftId);
    const review = (runId: string, rootPath = "") => api.reviewWorkspaceBatch(workspaceId, { runId, rootPath });
    expect((await api.run(workspaceId, draft.runId!)).workspacePlan).toBeUndefined();
    await expect(review(draft.runId!)).rejects.toThrow();
    const digest = draft.previewDigest!;
    const proposal = await client.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      requestedActions: ["plan"],
      revision: 1,
    });
    const approval = { workspaceId, digest, expectedGeneration: 0 };
    const prepared = await client.command("plugin.prepare", { ...approval, proposalId: proposal.result!.proposalId! });
    expect(
      (await client.command("plugin.activate", { ...approval, operationId: prepared.result!.operationId! })).status,
    ).toBe("accepted");
    const identity = { installationId: draftId, generation: 1, actionId: "plan", input: {} };
    const invoke = async () => {
      const selected = await api.reviewSelection(workspaceId, { ...identity, path: "work.ts" });
      const execution = await client.command("plugin.invoke", {
        workspaceId,
        ...identity,
        resourceRefs: [selected.handle],
      });
      expect(execution.status).toBe("accepted");
      const id = execution.result!.runId!;
      await vi.waitFor(
        async () =>
          expect(await api.run(workspaceId, id)).toMatchObject({
            status: "succeeded",
            workspacePlan: expect.arrayContaining([expect.objectContaining({ path: "work.ts" })]),
          }),
        { timeout: 6000 },
      );
      return id;
    };
    const approve = async (runId: string) => {
      const { changes, handle, requestDigest } = await review(runId);
      expect(changes[1]).toMatchObject({ path: "work.ts", before: "one\ntwo\n", after: "ONE\nTWO\n" });
      return { workspaceId, runId, handle, requestDigest };
    };
    const send = (payload: Awaited<ReturnType<typeof approve>>, commandId?: string) =>
      client.command("plugin.workspace.batch.apply", payload, commandId);
    const wait = (runId: string, patchStatus: string) =>
      vi.waitFor(async () => expect(await api.run(workspaceId, runId)).toMatchObject({ patchStatus }), {
        timeout: 6000,
      });
    const file = join(git, "work.ts");
    mkdirSync(join(git, "other"));
    writeFileSync(join(git, "other", "work.ts"), "one\ntwo\n");
    const id = await invoke();
    await expect(review(id, "other")).rejects.toThrow();
    const prior = await approve(id);
    const first = await approve(id);
    expect(first.requestDigest).not.toBe(prior.requestDigest);
    expect((await send(prior)).status).toBe("rejected");
    const acting = await agent("ask");
    await expect(acting.command("plugin.workspace.batch.apply", first)).rejects.toMatchObject({ code: "human_only" });
    writeFileSync(file, "local edit\n");
    expect((await send(first)).status).toBe("accepted");
    await wait(id, "declined");
    expect(readFileSync(file, "utf8")).toBe("local edit\n");
    expect(existsSync(join(git, "generated.ts"))).toBe(false);
    writeFileSync(file, "one\ntwo\n");
    const second = await approve(await invoke());
    const [accepted, again] = await Promise.all([send(second), send(second)]);
    expect([accepted.status, again.status].sort()).toEqual(["accepted", "rejected"]);
    const receipt = accepted.status === "accepted" ? accepted : again;
    await wait(second.runId, "applied");
    expect((await api.run(workspaceId, second.runId)).workspacePlan).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("ONE\nTWO\n");
    expect(readFileSync(join(git, "renamed.ts"), "utf8")).toBe("private-batch-body");
    expect(execFileSync("git", ["show", ":work.ts"], { cwd: git, encoding: "utf8" })).toBe("one\ntwo\n");
    expect(
      JSON.stringify([receipt, host.repo.plugins.records("run"), host.repo.plugins.records("effect")]),
    ).not.toMatch(/workspacePlan|private-batch-body|renamed\.ts|work\.ts/);
    await restart();
    await wait(second.runId, "applied");
    expect(await send(second, receipt.commandId)).toEqual(receipt);
    expect((await send(second)).status).toBe("rejected");
    unlinkSync(join(git, "renamed.ts"));
    writeFileSync(file, "one\ntwo\n");
    const third = await approve(await invoke());
    await client.command("plugin.disable", { workspaceId, installationId: draftId, expectedGeneration: 1 });
    expect((await send(third)).status).toBe("rejected");
    expect(existsSync(join(git, "generated.ts"))).toBe(false);
  },
  45000,
);
