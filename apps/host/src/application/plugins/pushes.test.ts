import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@ramulus/client";
import type { PluginPushComparison, PluginPushRequest } from "@ramulus/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createDarwinScriptRuntime, supportsDarwinRuntime } from "../../plugins/quickjs-runner.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { hasPluginCapability, type PluginActor } from "./context.ts";
import type { DraftConnector } from "./pulls.ts";
import { supportsPush } from "./pushes.ts";

it("reserves git.push for direct local operators and requires a complete connector", () => {
  const local: PluginActor = { id: "local-operator", kind: "operator", session: "session", readOnly: false };
  expect(hasPluginCapability(local, "git.push")).toBe(true);
  for (const patch of [
    { upstream: ["agent:other"], delegation: "origin" },
    { channel: "web" },
    { deviceGrant: "device" },
    { readOnly: true },
    { kind: "agent", id: "agent:test", channel: "cli" },
    { id: "browser:other", browserSession: "other" },
    { capabilities: ["workspace.changes.read"] },
    { delegated: ["workspace.changes.read"] },
  ] satisfies Partial<PluginActor>[]) {
    expect(hasPluginCapability({ ...local, ...patch }, "git.push")).toBe(false);
  }
  const connector = {
    target: vi.fn(),
    compare: vi.fn(),
    find: vi.fn(),
    create: vi.fn(),
    push: vi.fn(),
    comparePush: vi.fn(),
  };
  expect(supportsPush(connector)).toBe(false);
  expect(supportsPush({ ...connector, findPush: vi.fn() })).toBe(true);
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "plugin-push-"));
  const home = join(root, "home");
  const git = join(root, "repo");
  mkdirSync(home);
  mkdirSync(git);
  execFileSync("git", ["init", "-q"], {
    cwd: git,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const account = { id: "github", label: "Fixture", revision: "c".repeat(64) };
  const branch = { repo: "Example/project", head: "topic/local", headSha };
  const comparison: PluginPushComparison = {
    ...branch,
    base: "main",
    baseSha,
    mergeBase: baseSha,
    commits: [headSha],
    diff: "privatePatchMarker",
    commitText: "privateMessageMarker",
    packDigest: "d".repeat(64),
    repositoryId: 3,
    userId: 4,
    login: "operator",
    visibility: "private",
  };
  const state = {
    now: Date.now(),
    outcome: "ok",
    userId: 4,
    repositoryId: 3,
    remote: headSha,
    local: headSha,
  };
  const post = vi.fn();
  const pull = vi.fn();
  const lookup = vi.fn();
  const port: DraftConnector = {
    target: async () => ({ ...branch, headSha: state.local, accounts: [account] }),
    create: pull,
    find: pull,
    compare: pull,
    comparePush: async (_workspace, _request, _signal, check) => {
      check();
      return { ...comparison };
    },
    push: async (_workspace, _request, _comparison, signal, check, beforeSend) => {
      check();
      if (state.outcome === "before")
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      beforeSend({ ...comparison });
      post();
      if (state.outcome === "lost") throw Error("privateTransportMarker");
      if (state.outcome === "during")
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    findPush: async (request, match, _signal, check) => {
      check();
      lookup(match);
      return (
        match.headSha === state.remote &&
        match.head === branch.head &&
        match.userId === state.userId &&
        match.repositoryId === state.repositoryId &&
        request.headSha === match.headSha
      );
    },
  };
  const boot = () =>
    createHost(
      {
        home,
        host: "127.0.0.1",
        port: 0,
        dataDir: join(root, "host"),
        hostName: "Test",
        personalDir: join(root, "personal"),
        webDist: null,
      },
      {
        adapters: [createControlledAdapter("claude")],
        probeOnStart: false,
        nativeSyncHome: home,
        runtime: { now: () => state.now },
        pluginScripts: createDarwinScriptRuntime(),
        pluginDrafts: () => port,
      },
    );
  let host = boot();
  onTestFinished(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  let app = createApp(host);
  const client = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: host.token,
    fetch: (input, init) =>
      Promise.resolve(
        app.fetch(input instanceof Request ? input : new Request(input, init), {
          incoming: { socket: { remoteAddress: "127.0.0.1" } },
        }),
      ),
  });
  const api = client.plugins!;
  const workspaceId = (await client.command("workspace.add", { projectId: null, path: git, name: "fixture" })).result!
    .workspaceId!;
  const source = `import {defineAction,schema} from "ramulus";
export const meta={title:"Suggest push",uses:["workspace.changes.read","git.push"]};
export const suggest=defineAction({
  id:"suggest",uses:["workspace.changes.read"],optionalUses:["git.push"],
  input:schema.object({}),output:schema.string(),
  async run(ctx){const {files}=await ctx.workspace.changes();return String(files.length)}
});`;
  const draftId = (await client.command("plugin.draft.create", { workspaceId, title: "Suggest push" })).result!
    .draftId!;
  const { blobId } = await api.upload(workspaceId, draftId, source);
  await client.command("plugin.draft.checkpoint", {
    workspaceId,
    draftId,
    baseRevision: 0,
    files: [{ path: "plugin.ts", blobId }],
    deletes: [],
  });
  await vi.waitFor(async () => expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "ready" }), {
    timeout: 10000,
  });
  const draft = await api.draft(workspaceId, draftId);
  expect((await api.run(workspaceId, draft.runId!)).push).toBeUndefined();
  const digest = draft.previewDigest!;
  const proposalId = (
    await client.command("plugin.propose", { workspaceId, draftId, digest, revision: 1, requestedActions: ["suggest"] })
  ).result!.proposalId!;
  const base = { workspaceId, digest, expectedGeneration: 0 };
  const operationId = (await client.command("plugin.prepare", { ...base, proposalId })).result!.operationId!;
  expect((await client.command("plugin.activate", { ...base, operationId })).status).toBe("accepted");
  expect((await api.describe(workspaceId, draftId, "suggest")).availableOptional).toEqual(["git.push"]);
  const signal = AbortSignal.timeout(35000);
  const input = async () => {
    const runId = (
      await client.command("plugin.invoke", {
        workspaceId,
        installationId: draftId,
        generation: 1,
        actionId: "suggest",
        input: {},
        resourceRefs: [],
      })
    ).result!.runId!;
    await vi.waitFor(async () => expect((await api.run(workspaceId, runId)).push?.status).toBe("available"), {
      timeout: 5000,
    });
    const { accounts, ...target } = await api.pushTarget(workspaceId, runId, signal);
    return { ...target, runId, base: "main", accountId: accounts[0]!.id, revision: accounts[0]!.revision };
  };
  const review = async (request: PluginPushRequest) => api.reviewPush(workspaceId, request, signal);
  const approve = async (request: PluginPushRequest) => {
    const reply = await review(request);
    if (reply.status !== "review") throw Error("review required");
    expect(reply.expiresAt).toBe(state.now + 300000);
    expect(reply).toMatchObject(comparison);
    return { workspaceId, runId: request.runId, handle: reply.handle, requestDigest: reply.requestDigest };
  };
  return {
    state,
    comparison,
    account,
    client,
    review,
    approve,
    input,
    post,
    pull,
    lookup,
    headSha,
    workspaceId,
    restart: async () => {
      await host.close();
      host = boot();
      app = createApp(host);
    },
    effect: () => host.repo.plugins.records("effect")[0]?.data,
    recent: async () => (await api.details(workspaceId, draftId)).recent,
    run: (id: string) => api.run(workspaceId, id),
    finish: (id: string, status: string) =>
      vi.waitFor(async () => expect((await api.run(workspaceId, id)).push?.status).toBe(status), { timeout: 5000 }),
  };
}

it.runIf(supportsDarwinRuntime())(
  "binds a new-branch push to one review and rechecks its account and exact pack independently of draft PRs",
  async () => {
    const f = await fixture();
    const expired = await f.approve(await f.input());
    f.state.now += 300000;
    expect((await f.client.command("plugin.git.push", expired)).status).toBe("rejected");
    expect(f.effect()).toBeUndefined();
    const fields = await f.input();
    expect(await f.review({ ...fields, lookupOnly: true })).toEqual({ status: "absent" });
    await expect(f.review({ ...fields, repo: "Example/wrong" })).rejects.toThrow();
    f.comparison.commits.push("f".repeat(40));
    await expect(f.review(fields)).rejects.toThrow();
    f.comparison.commits.pop();
    const stale = await f.approve(fields);
    const fresh = await f.approve(fields);
    expect((await f.client.command("plugin.git.push", stale)).status).toBe("rejected");
    expect((await f.client.command("plugin.pull.create", fresh)).status).toBe("rejected");
    f.comparison.packDigest = "e".repeat(64);
    expect((await f.client.command("plugin.git.push", fresh)).status).toBe("accepted");
    await f.finish(fields.runId, "declined");
    const rotated = await f.approve(fields);
    f.account.revision = "f".repeat(64);
    expect((await f.client.command("plugin.git.push", rotated)).status).toBe("accepted");
    await f.finish(fields.runId, "declined");
    expect(f.post).not.toHaveBeenCalled();
    const next = await f.input();
    const approved = await f.approve(next);
    const receipt = await f.client.command("plugin.git.push", approved);
    expect(receipt.status).toBe("accepted");
    await f.finish(next.runId, "confirmed");
    expect(await f.recent()).toContainEqual(
      expect.objectContaining({ runId: next.runId, effect: "push", outcome: "confirmed" }),
    );
    expect(await f.client.command("plugin.git.push", approved, receipt.commandId)).toEqual(receipt);
    expect((await f.client.command("plugin.git.push", approved)).status).toBe("rejected");
    expect(f.post).toHaveBeenCalledTimes(1);
    expect(f.pull).not.toHaveBeenCalled();
    expect(JSON.stringify(f.effect())).not.toMatch(/Example|topic|privatePatchMarker|privateMessageMarker|Fixture/);
  },
  45000,
);

it.runIf(supportsDarwinRuntime()).each(["lost", "during"])(
  "only reconciles original account, repository and SHA after a %s push response",
  async (outcome) => {
    const f = await fixture();
    const fields = await f.input();
    const approved = await f.approve(fields);
    f.state.outcome = outcome;
    const receipt = await f.client.command("plugin.git.push", approved);
    expect(receipt.status).toBe("accepted");
    await vi.waitFor(() => expect(f.post).toHaveBeenCalledTimes(1));
    if (outcome === "lost") await f.finish(fields.runId, "unknown");
    await f.restart();
    expect(await f.client.command("plugin.git.push", approved, receipt.commandId)).toEqual(receipt);
    expect((await f.run(fields.runId)).push?.status).toBe("unknown");
    f.state.local = "e".repeat(40);
    const next = await f.input();
    f.state.remote = f.state.local;
    expect(await f.review(next)).toEqual({ status: "unknown" });
    f.state.remote = f.headSha;
    f.state.repositoryId = 123;
    expect(await f.review(next)).toEqual({ status: "unknown" });
    f.state.repositoryId = 3;
    f.state.userId = 99;
    expect(await f.review(next)).toEqual({ status: "unknown" });
    f.state.userId = 4;
    await expect(f.review({ ...next, lookupOnly: true })).rejects.toMatchObject({ code: "scope_changed" });
    expect(f.lookup).toHaveBeenLastCalledWith({ userId: 4, repositoryId: 3, head: "topic/local", headSha: f.headSha });
    await f.finish(fields.runId, "confirmed");
    await f.finish(next.runId, "available");
    await expect(f.review(next)).rejects.toMatchObject({ code: "scope_changed" });
    f.state.local = f.headSha;
    expect(await f.review({ ...(await f.input()), lookupOnly: true })).toEqual({ status: "existing" });
    expect(f.post).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.effect())).not.toContain("privateTransportMarker");
  },
  45000,
);

it.runIf(supportsDarwinRuntime())(
  "recovers an undispatched push reservation without sending or replaying it",
  async () => {
    const f = await fixture();
    const fields = await f.input();
    const approved = await f.approve(fields);
    f.state.outcome = "before";
    expect((await f.client.command("plugin.git.push", approved)).status).toBe("accepted");
    await vi.waitFor(() => expect(f.effect()).toMatchObject({ status: "applying", dispatched: false }));
    await f.restart();
    expect(f.effect()).toMatchObject({ status: "declined", dispatched: false });
    await f.finish(fields.runId, "declined");
    expect(await f.review({ ...(await f.input()), lookupOnly: true })).toEqual({ status: "absent" });
    expect(f.post).not.toHaveBeenCalled();
  },
  45000,
);
