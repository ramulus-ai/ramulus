import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createHostClient } from "@ramulus/client";
import {
  AccountVaultRoutes,
  AgentSoftwareRoutes,
  ConnectivityRoutes,
  type DeviceCapability,
  deviceProofPayload,
  FileContent,
  HostAccessRoutes,
  type HostInvitation,
  type Receipt,
  type RedeemInvite,
  type RemoteAccessStatus,
  Routes,
  type Snapshot,
  type StepUpStartResult,
  type StepUpStatus,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeCommand } from "../application/commands.ts";
import { LEGACY_SESSION_COOKIE, SESSION_MAX_AGE, STEP_UP_ELEVATION_TTL_MS } from "../auth.ts";
import type { HostConfig } from "../config.ts";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { openDb } from "../storage/db.ts";
import { createControlledAdapter } from "../testing/controlled-adapter.ts";
import { reviewRuntime, reviewSource } from "../testing/plugin-view.ts";
import { GRANT_TTL, MAX_GRANT_LIFETIME } from "./devices.ts";
import { detectTailscaleStatus, listLanIps, OFFICIAL_PUSH_GATEWAY_URL, OFFICIAL_RELAY_URL } from "./remote-access.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function makeConfig(overrides: Partial<HostConfig> = {}): HostConfig {
  const home = mkdtempSync(join(tmpdir(), "ramulus-conn-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Connectivity Test Mac",
    ...overrides,
  };
}

async function startFixture(
  options: {
    config?: HostConfig;
    pluginScripts?: ReturnType<typeof reviewRuntime>;
    env?: NodeJS.ProcessEnv;
    routes?: Array<
      | { kind: "lan" | "tailscale"; origin: string }
      | { kind: "relay"; origin: string; hostPublicKey: string; accessToken: string }
    >;
    pushFetch?: typeof fetch;
    adapter?: ReturnType<typeof createControlledAdapter>;
    detectTailscale?: () => Promise<{
      installed: boolean;
      running: boolean;
      dnsName: string | null;
      suggestedOrigin: string | null;
      httpsServeActive: boolean;
      recommendedServePort?: number | null;
      recommendedServeCommand?: string | null;
    }>;
    execTailscale?: (
      file: string,
      args: readonly string[],
      opts: { timeout: number; windowsHide: boolean; env?: NodeJS.ProcessEnv },
    ) => Promise<{ stdout: string; stderr: string }>;
    listLanIps?: () => string[];
    now?: () => number;
  } = {},
) {
  const cfg = options.config ?? makeConfig();
  const adapter = options.adapter ?? createControlledAdapter("codex");
  const env = { PATH: "", HOME: cfg.home, ...options.env };
  const host = createHost(cfg, {
    ...(options.pluginScripts ? { pluginScripts: options.pluginScripts } : {}),
    adapters: [adapter],
    probeOnStart: false,
    env,
    routes: options.routes ?? [{ kind: "lan", origin: "https://initial.lan.invalid" }],
    agentSoftware: { env, autoCheckOnStart: false },
    ...(options.now ? { runtime: { now: options.now } } : {}),
    ...(options.pushFetch ? { pushFetch: options.pushFetch } : {}),
    remoteAccess: {
      detectTailscale:
        options.detectTailscale ??
        (async () => ({
          installed: true,
          running: true,
          dnsName: "mac.tail1234.ts.net",
          suggestedOrigin: "https://mac.tail1234.ts.net",
          httpsServeActive: true,
        })),
      listLanIps: options.listLanIps ?? (() => ["192.168.1.42"]),
      ...(options.execTailscale ? { execTailscale: options.execTailscale } : {}),
    },
  });
  await host.executors.refresh();
  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  host.setBoundPort(addr.port);
  const origin = `http://127.0.0.1:${addr.port}`;
  const stop = async () => {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    }
    await host.close();
  };
  cleanup.push(stop);
  const operator = {
    authorization: `Ramulus-Host ${host.token}`,
    "content-type": "application/json",
  };
  const bearer = {
    authorization: `Bearer ${host.token}`,
    "content-type": "application/json",
  };
  return { cfg, host, app, adapter, origin, operator, bearer, stop };
}

async function pairDevice(
  host: ReturnType<typeof createHost>,
  opts: {
    name?: string;
    scope?: "full" | "all_workspaces" | "selected_workspaces";
    workspaceIds?: string[];
    capabilities: DeviceCapability[];
    lanOrigin?: string;
    relay?: boolean;
    now?: number;
  },
) {
  const invite = host.devices.issue(
    {
      scope: opts.scope ?? "selected_workspaces",
      workspaceIds: opts.workspaceIds ?? [],
      capabilities: opts.capabilities,
      ...(opts.lanOrigin ? { lanOrigin: opts.lanOrigin } : {}),
      relay: opts.relay ?? false,
    },
    opts.now,
  );
  if (!invite) throw new Error("Failed to issue invite");
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
  const input = {
    id: invite.id,
    code: invite.code,
    name: opts.name ?? "Paired Phone",
    deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
    devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
  };
  const proof = Buffer.from(
    await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
  ).toString("base64url");
  const grant = host.devices.redeem({ ...input, proof } as RedeemInvite, false, opts.now);
  if (!grant) throw new Error("Failed to redeem invite");
  const headers = {
    "content-type": "application/json",
    authorization: `Ramulus-Device ${input.deviceToken}`,
    "x-ramulus-host": invite.hostId,
    "x-ramulus-epoch": invite.dataEpoch,
  };
  return { invite, grant, token: input.deviceToken, headers };
}

async function pairBrowser(
  origin: string,
  operatorHeaders: Record<string, string>,
  host: ReturnType<typeof createHost>,
  browserCookies?: string,
) {
  const pairRes = await fetch(origin + Routes.pairCodes, {
    method: "POST",
    headers: { authorization: `Bearer ${host.token}` },
  });
  expect(pairRes.status).toBe(200);
  const { code } = (await pairRes.json()) as { code: string };
  const redeemRes = await fetch(origin + Routes.pair, {
    method: "POST",
    headers: { "content-type": "application/json", origin, ...(browserCookies ? { cookie: browserCookies } : {}) },
    body: JSON.stringify({ code }),
  });
  expect(redeemRes.status).toBe(200);
  const setCookie = redeemRes.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0] ?? "";
  expect(cookie.startsWith(`${host.auth.sessionCookieName}=`)).toBe(true);
  return { cookie, sessionId: cookie.slice(cookie.indexOf("=") + 1), operatorHeaders };
}

describe("Workspace plugin sessions", () => {
  async function site() {
    // This path exercises a real Git status read. The connectivity fixture otherwise disables subprocess discovery.
    const pluginScripts = reviewRuntime();
    const f = await startFixture({ pluginScripts, env: { PATH: process.env.PATH ?? "" } });
    const local = () => createHostClient({ baseUrl: f.origin, token: f.host.token, retryDelaysMs: [] });
    const operator = local();
    async function add(name: string) {
      const path = join(f.cfg.home, name);
      mkdirSync(path);
      execFileSync("git", ["init", "-q"], { cwd: path });
      writeFileSync(join(path, "staged.ts"), "export const answer = 3;\n");
      execFileSync("git", ["add", "staged.ts"], { cwd: path });
      const receipt = await operator.command("workspace.add", { projectId: null, path, name });
      return receipt.result!.workspaceId!;
    }
    const workspaceId = await add("selected");
    async function device() {
      const paired = await pairDevice(f.host, { workspaceIds: [workspaceId], capabilities: ["read"] });
      const connect = (baseUrl = f.origin, dataEpoch = paired.invite.dataEpoch) =>
        createHostClient({
          baseUrl,
          device: { token: paired.token, hostId: paired.invite.hostId, dataEpoch },
          retryDelaysMs: [],
        });
      return { connect, client: connect(), grant: paired.grant };
    }
    return { f, workspaceId, local, operator, device, add, pluginScripts };
  }

  it("announces the first Agent draft only to subscribed operators over the existing TCP stream", async () => {
    const { f, workspaceId, operator, device, local } = await site();
    const phone = (await device()).client;
    const controller = new AbortController();
    const streams: Promise<void>[] = [];
    function listen(client: typeof operator) {
      const hints: boolean[] = [];
      const events: string[] = [];
      const open = vi.fn();
      streams.push(
        (async () => {
          try {
            for await (const event of client.observe(0, controller.signal, open, {
              onPluginActivity: (value) => hints.push(value),
            }))
              events.push(event.type);
          } catch (error) {
            if (!controller.signal.aborted) throw error;
          }
        })(),
      );
      return { hints, events, open };
    }
    try {
      const owner = listen(operator);
      const paired = listen(phone);
      await vi.waitFor(() => {
        expect(owner.hints).toEqual([false]);
        expect(paired.open).toHaveBeenCalled();
      });
      await operator.command("plugin.draft.create", { workspaceId, title: "Operator" });
      const create = await operator.command("agent.create", {
        workspaceId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Test",
        mentions: [],
      });
      const agentId = create.result!.agentId!;
      const token = f.host.agentAccess.issueSessionToken(agentId);
      expect(token).toBeTruthy();
      const agent = createHostClient({ baseUrl: f.origin, agentToken: token, retryDelaysMs: [] });
      const result = await agent.command("plugin.draft.create", { workspaceId, title: "Draft" });
      expect(result.status).toBe("accepted");
      await vi.waitFor(() => expect(owner.hints).toEqual([false, true]));
      const snapshot = await operator.plugins!.activity(workspaceId, agentId);
      expect(snapshot.draft?.draftId).toBe(result.result!.draftId);
      const again = listen(local());
      await vi.waitFor(() => expect(again.hints).toEqual([true]));
      expect(paired.hints).toEqual([]);
      expect(owner.events.some((type) => type.startsWith("plugin."))).toBe(false);
    } finally {
      controller.abort();
      await Promise.all(streams);
    }
  });

  it.each(["create", "steer"] as const)(
    "binds Agent plugin authority to a paired %s and retires old receipts",
    async (input) => {
      const { f, workspaceId, operator, add } = await site();
      const hidden = await add("not-paired");
      const paired = await pairDevice(f.host, { workspaceIds: [workspaceId], capabilities: ["read", "operate"] });
      const phone = createHostClient({
        baseUrl: f.origin,
        device: { token: paired.token, hostId: paired.invite.hostId, dataEpoch: paired.invite.dataEpoch },
        retryDelaysMs: [],
      });
      const created = await (input === "create" ? phone : operator).command("agent.create", {
        workspaceId,
        executor: "codex",
        permissionMode: "ask",
        model: null,
        effort: null,
        parentId: null,
        text: "Use a plugin to count changes",
        mentions: [],
      });
      expect(created.status).toBe("accepted");
      const agentId = created.result!.agentId!;
      const session = await f.adapter.waitForSend(1);
      if (input === "create") expect(session.sent[0]?.text).not.toContain("<ramulus-plugin-action-hints>");
      else expect(session.sent[0]?.text).toContain("<ramulus-plugin-action-hints>");
      const token = f.host.agentAccess.issueSessionToken(agentId);
      const agent = createHostClient({ baseUrl: f.origin, agentToken: token, retryDelaysMs: [] });
      const draft = { workspaceId, title: "Private draft" };
      if (input === "steer") {
        const accepted = await agent.command("plugin.draft.create", draft, "prior-private");
        expect(accepted.status).toBe("accepted");
        expect(await agent.getReceipt!("prior-private")).toEqual(accepted);
        // A preview database can have both regular command results and plugin
        // handles under the same unscoped Agent binding.
        const samples = [
          accepted.result!,
          { handle: "psel-legacy" },
          { proposalId: "pp-legacy" },
          { runId: "prun-legacy" },
          { viewLease: "pview-legacy" },
          { operationId: "pop-legacy" },
          { buildId: "pb-legacy" },
          { runId: "schedule-run-legacy" },
          { agentId },
        ];
        for (const [i, result] of samples.entries()) {
          const commandId = `unscoped-${i}`;
          const receipt = { ...accepted, commandId, result };
          f.host.repo.write(() => {
            f.host.repo.bindReceipt(commandId, `agent:${agentId}`, "legacy");
            f.host.repo.saveReceipt(receipt);
          });
          const ordinary = "agentId" in result || result.runId === "schedule-run-legacy";
          expect(await agent.getReceipt!(commandId)).toEqual(ordinary ? receipt : null);
          expect(await operator.getReceipt!(commandId)).toEqual(receipt);
          expect(await phone.getReceipt!(commandId)).toBeNull();
        }
        const earlier = await agent.command("plugin.invoke", {
          workspaceId,
          installationId: "builtin-changes-ranking",
          generation: 1,
          actionId: "open",
          input: {},
          resourceRefs: [],
        });
        const oldRun = earlier.result!.runId!;
        await vi.waitFor(async () => expect((await agent.plugins!.run(workspaceId, oldRun)).status).toBe("succeeded"), {
          timeout: 8000,
        });
        const cursor = (await agent.plugins!.changes(workspaceId, 0)).seq;
        const priorStream = agent.plugins!.events(workspaceId, cursor, AbortSignal.timeout(5000));
        expect((await priorStream.next()).value).toMatchObject({ seq: cursor, events: [] });
        const closing = priorStream.next();
        expect(f.host.pluginService.activeResources()).toMatchObject({ views: 1, sourceWatches: 1 });
        expect(
          (await phone.command("agent.send", { agentId, text: "Continue", mentions: [], mode: "steer" })).status,
        ).toBe("accepted");
        expect(session.steered).toHaveLength(1);
        expect((await closing).done).toBe(true);
        expect(f.host.pluginService.activeResources()).toMatchObject({ views: 0, sourceWatches: 0, jobs: 0 });
        await expect(agent.plugins!.draft(workspaceId, accepted.result!.draftId!)).rejects.toThrow();
        expect(await agent.getReceipt!("prior-private")).toBeNull();
        const redacted = await agent.plugins!.changes(workspaceId, 0);
        expect(redacted.events.map((event) => event.resourceId)).not.toContain(oldRun);
        await expect(agent.plugins!.run(workspaceId, oldRun)).rejects.toThrow();
        expect((await agent.command("plugin.cancel", { workspaceId, runId: oldRun })).error?.code).toBe("not_found");
        expect(f.host.repo.plugins.record(workspaceId, "run", oldRun)?.data).toMatchObject({ status: "succeeded" });
        expect((await agent.command("plugin.draft.create", draft, "prior-private")).error?.code).toBe(
          "command_conflict",
        );
        expect((await operator.plugins!.activity(workspaceId, agentId)).draft?.draftId).toBe(accepted.result!.draftId);
      }
      const limited = await agent.plugins!.list(workspaceId);
      expect(await agent.plugins!.tools(workspaceId)).toEqual([]);
      expect(limited).toMatchObject({
        canManage: false,
        items: [{ installationId: "builtin-changes-ranking", actions: ["open"] }],
      });
      await expect(agent.plugins!.list(hidden)).rejects.toThrow();
      expect((await agent.command("plugin.draft.create", draft)).error?.code).toBe("permission_denied");
      const open = {
        workspaceId,
        installationId: "builtin-changes-ranking",
        generation: 1,
        actionId: "open",
        input: {},
        resourceRefs: [],
      };
      expect((await agent.command("plugin.invoke", { ...open, actionId: "count" })).error?.code).toBe(
        "permission_denied",
      );
      const invocation = await agent.command("plugin.invoke", open);
      expect(invocation.status).toBe("accepted");
      const runId = invocation.result!.runId!;
      await vi.waitFor(async () => expect((await agent.plugins!.run(workspaceId, runId)).status).toBe("succeeded"), {
        timeout: 8000,
      });
      const changes = await agent.plugins!.changes(workspaceId, limited.seq);
      expect(changes.events.map((event) => event.resourceId)).toContain(runId);
      const stream = agent.plugins!.events(workspaceId, changes.seq, AbortSignal.timeout(5000));
      expect((await stream.next()).value).toMatchObject({ seq: changes.seq, events: [] });
      const end = stream.next();
      expect(f.host.devices.revoke(paired.grant.id)).toBe(true);
      expect((await end).done).toBe(true);
      expect(f.host.agentAccess.liveSessionId(agentId)).toBeTruthy();
      await expect(agent.plugins!.run(workspaceId, runId)).rejects.toThrow();
      expect((await agent.command("plugin.invoke", open)).error?.code).toBe("permission_denied");
      expect(await agent.getReceipt!(invocation.commandId)).toBeNull();
    },
    35000,
  );

  it.each(["operator", "automatic", "manual", "edit", "steer", "mixed", "legacy"] as const)(
    "keeps plugin access scoped across queued %s input",
    async (mode) => {
      const { f, workspaceId, operator } = await site();
      async function pair() {
        const paired = await pairDevice(f.host, { workspaceIds: [workspaceId], capabilities: ["read", "operate"] });
        return createHostClient({
          baseUrl: f.origin,
          device: { token: paired.token, hostId: paired.invite.hostId, dataEpoch: paired.invite.dataEpoch },
          retryDelaysMs: [],
        });
      }
      const phone = await pair();
      const created = await operator.command("agent.create", {
        workspaceId,
        executor: "codex",
        permissionMode: "ask",
        model: null,
        effort: null,
        parentId: null,
        text: "First turn",
        mentions: [],
      });
      const agentId = created.result!.agentId!;
      const session = await f.adapter.waitForSend(1);
      const token = f.host.agentAccess.issueSessionToken(agentId);
      const agent = createHostClient({ baseUrl: f.origin, agentToken: token, retryDelaysMs: [] });
      const initial = await agent.command("plugin.draft.create", { workspaceId, title: "Continue editing" });
      expect(initial.status).toBe("accepted");
      const draftId = initial.result!.draftId!;
      const send = { agentId, text: "Next turn", mentions: [], mode: "queue" as const };
      const dropped = await phone.command("agent.send", send);
      const withdrawn = dropped.result!.followUpId!;
      const pending = (id: string) => f.host.repo.plugins.record(workspaceId, "queuedSource", id);
      expect(pending(withdrawn)).toBeTruthy();
      expect((await operator.command("agent.followUp.withdraw", { agentId, itemId: withdrawn })).status).toBe(
        "accepted",
      );
      expect(pending(withdrawn)).toBeNull();
      const sender = mode === "operator" || mode === "edit" ? operator : phone;
      const queued = await sender.command("agent.send", send);
      const itemId = queued.result!.followUpId!;
      expect(pending(itemId)?.owner).toBe(agentId);
      if (mode === "edit" || mode === "mixed" || mode === "manual") {
        const editor = mode === "edit" ? phone : mode === "mixed" ? await pair() : operator;
        expect(
          (await editor.command("agent.followUp.edit", { agentId, itemId, revision: 0, text: "Edited", mentions: [] }))
            .status,
        ).toBe("accepted");
      }
      if (mode === "legacy")
        f.host.repo.write(() => f.host.repo.plugins.eraseRecord(workspaceId, "queuedSource", itemId));
      // Even an authorized operator reusing a pruned command ID cannot
      // turn a device submission into a local submission.
      if (mode === "manual") {
        f.host.repo.pruneReceipts(0);
        expect((await operator.command("agent.rename", { agentId, title: "Updated" }, queued.commandId)).status).toBe(
          "accepted",
        );
      }
      expect((await agent.plugins!.draft(workspaceId, draftId)).draftId).toBe(draftId);
      if (mode === "steer") {
        expect((await operator.command("agent.followUp.steer", { agentId, itemId, revision: 1 })).error?.code).toBe(
          "follow_up_changed",
        );
        expect((await agent.plugins!.draft(workspaceId, draftId)).draftId).toBe(draftId);
        expect((await operator.command("agent.followUp.steer", { agentId, itemId, revision: 0 })).status).toBe(
          "accepted",
        );
        expect(session.steered).toHaveLength(1);
      } else {
        if (mode === "manual")
          expect((await operator.command("agent.followUp.pause", { agentId, paused: true })).status).toBe("accepted");
        session.emit({ type: "turn.done", status: "completed", message: null });
        if (mode === "manual") {
          await vi.waitFor(() => expect(f.host.repo.agent(agentId)?.state).toBe("idle"));
          expect((await operator.command("agent.followUp.continue", { agentId, itemId })).status).toBe("accepted");
        }
        await vi.waitFor(() => expect(session.sent.length).toBe(2), { timeout: 5500 });
      }
      expect(pending(itemId)).toBeNull();
      expect(await agent.getReceipt!(initial.commandId)).toBeNull();
      if (mode === "operator") {
        expect((await agent.plugins!.draft(workspaceId, draftId)).draftId).toBe(draftId);
        expect((await agent.command("plugin.draft.create", { workspaceId, title: "Second turn" })).status).toBe(
          "accepted",
        );
        return;
      }
      await expect(agent.plugins!.draft(workspaceId, draftId)).rejects.toThrow();
      expect((await agent.command("plugin.draft.create", { workspaceId, title: "Restricted" })).error?.code).toBe(
        "permission_denied",
      );
      if (mode === "mixed" || mode === "legacy") await expect(agent.plugins!.list(workspaceId)).rejects.toThrow();
      else
        expect((await agent.plugins!.list(workspaceId)).items).toMatchObject([
          { installationId: "builtin-changes-ranking", actions: ["open"] },
        ]);
    },
    20000,
  );

  it("allows a full device to create a conversation without granting a private plugin copy", async () => {
    const { f, workspaceId, operator } = await site();
    const paired = await pairDevice(f.host, { scope: "full", capabilities: ["read", "operate"] });
    const phone = createHostClient({
      baseUrl: f.origin,
      device: { token: paired.token, hostId: paired.invite.hostId, dataEpoch: paired.invite.dataEpoch },
      retryDelaysMs: [],
    });
    const draftId = (await operator.command("plugin.draft.create", { workspaceId, title: "Private" })).result!.draftId!;
    const { blobId } = await operator.plugins!.upload(workspaceId, draftId, reviewSource("First"));
    const saved = await operator.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    expect(saved.status).toBe("accepted");
    const { hostId, dataEpoch, revision, sourceDigest } = await operator.plugins!.editingBase(workspaceId, draftId);
    const pluginDraft = { hostId, dataEpoch, workspaceId, draftId, revision, sourceDigest: sourceDigest! };
    const create = {
      workspaceId,
      executor: "codex",
      permissionMode: "ask" as const,
      model: null,
      effort: null,
      parentId: null,
      text: "Test",
      mentions: [],
    };
    expect(await phone.command("agent.create", { ...create, pluginDraft })).toMatchObject({
      status: "rejected",
      error: { code: "permission_denied" },
    });
    expect(f.host.repo.agentsByWorkspace(workspaceId)).toHaveLength(0);
    expect((await phone.command("agent.create", create)).status).toBe("accepted");
  }, 20_000);

  it("keeps even a full device grant on the shipped view regardless of transport hints", async () => {
    const { f, workspaceId, operator } = await site();
    const paired = await pairDevice(f.host, { scope: "full", capabilities: ["read"] });
    const installationId = "builtin-changes-ranking";
    const request = (route: string, body?: object) =>
      fetch(
        `${f.origin}${route}?workspaceId=${workspaceId}&distributionId=desktop&pluginSdkMax=1.2&changeSlots=1&actionAvailability=1&runTrace=1&viewNodes=unsupported`,
        {
          headers: { ...paired.headers, "x-ramulus-distribution": "desktop", "user-agent": "Ramulus Desktop" },
          ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        },
      );
    const advertised = await request(Routes.pluginCapabilities);
    expect(advertised.status).toBe(200);
    expect(await advertised.json()).toMatchObject({
      sdkMinor: 2,
      features: ["toggle", "ranked-list"],
      capabilities: ["workspace.changes.read"],
      entries: ["builtin"],
    });
    const page = await (await request(Routes.pluginInstallations)).json();
    expect(page).toMatchObject({ canManage: false, items: [{ installationId, actions: ["open"] }] });
    expect(page.items[0]).not.toHaveProperty("changeSlots");
    for (const route of [
      Routes.pluginActivity,
      Routes.pluginDrafts,
      Routes.pluginDetails(installationId),
      Routes.pluginAction(installationId, "open"),
    ]) {
      const result = await request(route);
      expect([403, 404], route).toContain(result.status);
    }
    for (const route of [
      Routes.pluginSourceImport,
      Routes.pluginDirectory,
      Routes.pluginSync,
      Routes.pluginTextTrial,
      Routes.pluginModelReview,
      Routes.pluginPullTarget,
      Routes.pluginPullReview,
      Routes.pluginTaskReview,
      Routes.pluginWorkspaceReview,
      Routes.pluginAutomationReview,
      Routes.pluginTurnHookReview,
      Routes.pluginSelectionReview,
    ]) {
      const result = await request(route, {});
      expect([403, 404], route).toContain(result.status);
    }
    const start = { workspaceId, installationId, generation: 1, actionId: "open", input: {}, resourceRefs: [] };
    const attempts = [
      { ...start, installationId: "private" },
      { ...start, actionId: "count", input: { staged: true } },
      { ...start, input: { includeTests: true, channel: "cli" } },
      { ...start, resourceRefs: ["ref1", "ref2"] },
    ];
    for (const [i, input] of attempts.entries()) {
      const result = await request(Routes.commands, { ...input, type: "plugin.invoke", commandId: `cmd-limited-${i}` });
      expect(result.status).toBe(403);
    }
    expect(f.host.pluginService.changes(paired.grant.id, workspaceId, page.seq).events).toEqual([]);
    const count = await operator.command("plugin.invoke", { ...start, actionId: "count", input: { staged: true } });
    expect(count.status).toBe("accepted");
    expect((await request(Routes.pluginRun(count.result!.runId!))).status).toBe(404);
    expect(
      (await request(Routes.commands, { ...start, type: "plugin.invoke", commandId: "cmd-limited-0" })).status,
    ).toBe(200);
  }, 35_000);

  it("refreshes sharing choices only for the local operator after pairing and unpairing", async () => {
    const { f, workspaceId, operator, device } = await site();
    const api = operator.plugins!;
    const seq = (await api.list(workspaceId)).seq;
    const stream = api.events(workspaceId, seq, AbortSignal.timeout(10000));
    const expired = [{ type: "plugin.access.changed", status: "expired", resourceId: "devices", workspaceId }];
    try {
      expect((await stream.next()).value?.events).toEqual([]);
      const first = stream.next();
      const reader = (await device()).client;
      expect((await first).value?.events).toMatchObject(expired);
      const second = await device();
      expect((await stream.next()).value?.events).toMatchObject(expired);
      expect(f.host.devices.revoke(second.grant.id)).toBe(true);
      expect((await stream.next()).value?.events).toMatchObject(expired);
      expect((await reader.plugins!.changes(workspaceId, seq)).events).toEqual([]);
    } finally {
      await stream.return(undefined);
    }
  }, 15000);

  it("shares one inert panel with a paired reader until the operator revokes or retires that version", async () => {
    const { f, workspaceId, operator, add, pluginScripts } = await site();
    const other = await add("other");
    const paired = await pairDevice(f.host, { scope: "full", capabilities: ["read"] });
    const sibling = await pairDevice(f.host, { workspaceIds: [workspaceId], capabilities: ["read"] });
    const outside = await pairDevice(f.host, { workspaceIds: [other], capabilities: ["read"] });
    const phone = createHostClient({
      baseUrl: f.origin,
      device: { token: paired.token, hostId: paired.invite.hostId, dataEpoch: paired.invite.dataEpoch },
      retryDelaysMs: [],
    });
    const query = (route: string, headers = paired.headers, workspace = workspaceId) =>
      fetch(`${f.origin}${route}?workspaceId=${workspace}&remoteViews=1`, { headers });
    const catalog = async (headers = paired.headers, workspace = workspaceId) =>
      (await (await query(Routes.pluginInstallations, headers, workspace)).json()).items;
    const api = operator.plugins!;
    const draftId = (await operator.command("plugin.draft.create", { workspaceId, title: "Panel" })).result!.draftId!;
    const { blobId } = await api.upload(workspaceId, draftId, reviewSource("Include tests"));
    await operator.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    await vi.waitFor(async () => expect((await api.draft(workspaceId, draftId)).previewRevision).toBe(1), {
      timeout: 12000,
    });
    const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
    const proposal = await operator.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      revision: 1,
      requestedActions: ["open"],
    });
    const install = { workspaceId, digest, expectedGeneration: 0 };
    const prepared = await operator.command("plugin.prepare", { ...install, proposalId: proposal.result!.proposalId! });
    expect(
      (await operator.command("plugin.activate", { ...install, operationId: prepared.result!.operationId! })).status,
    ).toBe("accepted");
    const scope = { workspaceId, installationId: draftId };
    const invoke = { ...scope, generation: 1, actionId: "open", input: {}, resourceRefs: [] };
    const access = async () => (await api.details(workspaceId, draftId)).deviceAccess!;
    const before = await access();
    expect(before?.devices.map((d) => d.id).sort()).toEqual([paired.grant.id, sibling.grant.id].sort());
    const grant = {
      ...scope,
      expectedGeneration: 1,
      digest,
      deviceId: paired.grant.id,
      binding: before.binding,
      enabled: true,
    };
    expect(await catalog()).toHaveLength(1);
    await expect(phone.command("plugin.invoke", invoke)).rejects.toMatchObject({ status: 403 });
    await expect(phone.command("plugin.device.access", grant)).rejects.toMatchObject({ status: 403 });
    expect((await operator.command("plugin.device.access", { ...grant, deviceId: outside.grant.id })).status).toBe(
      "rejected",
    );
    const cursor = (await phone.plugins!.list(workspaceId)).seq;
    const stream = phone.plugins!.events(workspaceId, cursor, AbortSignal.timeout(8000));
    try {
      await stream.next();
      const update = stream.next();
      expect((await operator.command("plugin.device.access", grant)).status).toBe("accepted");
      expect((await update).value?.events).toMatchObject([{ type: "plugin.access.changed", resourceId: "workspace" }]);
    } finally {
      await stream.return(undefined);
    }
    expect((await operator.command("plugin.device.access", { ...grant, enabled: false })).error?.code).toBe(
      "consent_expired",
    );
    expect((await phone.plugins!.list(workspaceId)).items).toHaveLength(1);
    expect(await catalog(sibling.headers)).toHaveLength(1);
    expect(await catalog(paired.headers, other)).toHaveLength(1);
    expect((await query(Routes.pluginDetails(draftId))).status).toBe(404);
    const rows = await catalog();
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({
      ...scope,
      digest,
      generation: 1,
      title: expect.any(String),
      origin: "private",
      status: "active",
      actions: ["open"],
      entry: "script",
      view: "open",
    });
    for (const override of [
      { workspaceId: other },
      { actionId: "count" },
      { input: { flag: true } },
      { resourceRefs: ["path"] },
      { generation: 2 },
    ])
      await expect(phone.command("plugin.invoke", { ...invoke, ...override })).rejects.toMatchObject({ status: 403 });
    const start = await phone.command("plugin.invoke", invoke);
    expect(start.status).toBe("accepted");
    const id = start.result!.runId!;
    const read = () => phone.plugins!.run(workspaceId, id);
    await vi.waitFor(async () => expect((await read()).status).toBe("succeeded"), { timeout: 12000 });
    const run = await read();
    expect(run).toMatchObject({
      mode: "read",
      frame: { root: { kind: "panel", children: [{ kind: "text" }, { kind: "meter", label: "staged.ts", value: 1 }] } },
    });
    expect(run).not.toHaveProperty("result");
    expect(JSON.stringify(run.frame)).not.toContain('"event"');
    expect((await query(Routes.pluginRun(id), sibling.headers)).status).toBe(404);
    const set = async (enabled: boolean) => {
      const binding = (await access()).binding;
      expect((await operator.command("plugin.device.access", { ...grant, enabled, binding })).status).toBe("accepted");
    };
    await set(false);
    expect(await catalog()).toHaveLength(1);
    await expect(read()).rejects.toThrow();
    await set(true);
    await expect(read()).rejects.toThrow();
    const fault = vi.spyOn(pluginScripts, "execute").mockRejectedValueOnce(new Error("private guest message"));
    const failedId = (await phone.command("plugin.invoke", invoke)).result!.runId!;
    const failed = () => phone.plugins!.run(workspaceId, failedId);
    await vi.waitFor(async () => expect((await failed()).status).toBe("failed"), { timeout: 12000 });
    expect((await failed()).diagnostic).toEqual({ code: "health_failed", retry: "refresh" });
    fault.mockRestore();
    expect(
      (await operator.command("plugin.safeMode", { workspaceId, enabled: true, expectedRevision: 0 })).status,
    ).toBe("accepted");
    await expect(failed()).rejects.toThrow();
    expect(await catalog()).toHaveLength(1);
    expect(
      (await operator.command("plugin.safeMode", { workspaceId, enabled: false, expectedRevision: 1 })).status,
    ).toBe("accepted");
    expect(await catalog()).toHaveLength(1);
    await set(true);
    const seq = (await phone.plugins!.list(workspaceId)).seq;
    expect((await operator.command("plugin.disable", { ...scope, expectedGeneration: 1 })).status).toBe("accepted");
    expect((await phone.plugins!.changes(workspaceId, seq)).events).toContainEqual(
      expect.objectContaining({
        type: "plugin.access.changed",
        resourceId: "workspace",
      }),
    );
    expect(await catalog()).toHaveLength(1);
    await expect(phone.command("plugin.invoke", invoke)).rejects.toMatchObject({ status: 403 });
  }, 40000);

  it("retires browser plugin streams, imports, previews and Agent access without disturbing a second session", async () => {
    const { f, workspaceId } = await site();
    const { host, origin } = f;
    const resources = () => host.pluginService.activeResources();
    const open = { workspaceId, installationId: "builtin-changes-ranking", actionId: "open", generation: 1 };
    async function browser() {
      const paired = await pairBrowser(origin, f.operator, host);
      const client = createHostClient({
        baseUrl: origin,
        retryDelaysMs: [],
        fetch: (input, init) => {
          const req = new Request(input, init);
          req.headers.set("cookie", paired.cookie);
          req.headers.set("origin", origin);
          return fetch(req);
        },
      });
      const selected = await client.command("plugin.selection", { ...open, paths: ["staged.ts"] });
      expect(selected.status).toBe("accepted");
      const current = host.auth.listBrowserSessions(paired.sessionId).find((s) => s.current)!;
      return { ...paired, client, current, handle: selected.result!.handle! };
    }
    const first = await browser();
    const second = await browser();
    const api = first.client.plugins!;
    const draftId = (await first.client.command("plugin.draft.create", { workspaceId, title: "Browser sample" }))
      .result!.draftId!;
    const rawUpload = async (path: string, type: string, from: string, body: BodyInit) => {
      const response = await fetch(`${origin}${path}?workspaceId=${workspaceId}`, {
        method: "POST",
        headers: { cookie: first.cookie, origin: from, "content-type": type },
        body,
      });
      await response.body?.cancel();
      return response.status;
    };
    const endpoint = Routes.pluginBlob(draftId);
    const bytes = "application/octet-stream";
    expect(await rawUpload(endpoint, "text/plain", origin, "source")).toBe(400);
    expect(await rawUpload(endpoint, bytes, "https://other.invalid", "source")).toBe(403);
    expect(await rawUpload(Routes.pluginSourceImport, bytes, origin, "{}")).toBe(400);
    expect(await rawUpload(endpoint, bytes, origin, new Uint8Array([0xff]))).toBe(400);
    expect(await rawUpload(endpoint, bytes, origin, "x".repeat(256 * 1024 + 1))).toBe(413);
    const exact = "\uFEFFexport const a = 5;\r\n";
    expect(await api.upload(workspaceId, draftId, exact)).toEqual({
      blobId: createHash("sha256").update(exact).digest("hex"),
    });
    const { blobId } = await api.upload(workspaceId, draftId, reviewSource("Example"));
    await first.client.command("plugin.draft.checkpoint", {
      workspaceId,
      draftId,
      baseRevision: 0,
      files: [{ path: "plugin.tsx", blobId }],
      deletes: [],
    });
    await vi.waitFor(async () => expect((await api.draft(workspaceId, draftId)).previewRevision).toBe(1), {
      timeout: 8000,
    });
    const bundle = await api.exportSource(workspaceId, draftId, 1);
    await api.prepareSource(workspaceId, JSON.stringify(bundle));
    const created = await first.client.command("agent.create", {
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Open changes",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    const token = host.agentAccess.issueSessionToken(agentId);
    expect(token).toBeTruthy();
    const agent = createHostClient({ baseUrl: origin, agentToken: token, retryDelaysMs: [] });
    const input = { ...open, input: {}, resourceRefs: [] };
    const run = await agent.command("plugin.invoke", input);
    await vi.waitFor(
      async () => expect((await agent.plugins!.run(workspaceId, run.result!.runId!)).status).toBe("succeeded"),
      { timeout: 8000 },
    );
    const workbench = async (cookie: string) => {
      const response = await fetch(`${origin}${Routes.events}?pluginHints=1&since=${host.repo.lastSeq()}`, {
        headers: { origin, cookie },
        signal: AbortSignal.timeout(8000),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      const ended = vi.fn();
      const drain = (async () => {
        while (!(await reader.read()).done) {
          /* Ignore connected and activity frames. */
        }
        ended();
      })();
      cleanup.push(() => reader.cancel().catch(() => {}));
      return { drain, ended };
    };
    const main = await workbench(first.cookie);
    const other = await workbench(second.cookie);
    const stream = api.events(workspaceId, (await api.list(workspaceId)).seq, AbortSignal.timeout(8000));
    expect((await stream.next()).done).toBe(false);
    expect(resources()).toMatchObject({ subscriptions: 1, views: 2, selections: 2, imports: 1, sourceWatches: 4 });
    const done = stream.next();
    const oldSession = api.session;
    const oldEditor = api.editingSession;
    const logout = await fetch(origin + ConnectivityRoutes.browserLogout, {
      method: "POST",
      headers: { origin, cookie: first.cookie, "content-type": "application/json" },
    });
    expect(await logout.json()).toMatchObject({ revoked: true });
    expect((await done).done).toBe(true);
    await vi.waitFor(() => expect(main.ended).toHaveBeenCalledOnce(), { timeout: 1800 });
    await main.drain;
    expect(other.ended).not.toHaveBeenCalled();
    expect(resources()).toMatchObject({ subscriptions: 0, views: 0, selections: 1, imports: 0, sourceWatches: 1 });
    expect(host.agentAccess.liveSessionId(agentId)).toBeTruthy();
    await expect(agent.plugins!.list(workspaceId)).rejects.toThrow();
    await expect(api.list(workspaceId)).rejects.toThrow();
    expect(oldSession.aborted).toBe(true);
    expect(oldEditor.aborted).toBe(true);
    expect(second.client.plugins!.session.aborted).toBe(false);
    const remaining = await second.client.command("plugin.invoke", { ...input, resourceRefs: [second.handle] });
    await vi.waitFor(
      async () => expect((await second.client.plugins!.run(workspaceId, remaining.result!.runId!)).frame).toBeTruthy(),
      { timeout: 8000 },
    );
    expect(resources()).toMatchObject({ views: 1, selections: 0, sourceWatches: 1 });
    const removed = await fetch(`${origin}${ConnectivityRoutes.browserSessions}/${second.current.id}`, {
      method: "DELETE",
      headers: f.operator,
    });
    expect(removed.status).toBe(200);
    await removed.body?.cancel();
    await vi.waitFor(() => expect(other.ended).toHaveBeenCalledOnce(), { timeout: 1800 });
    await other.drain;
    expect(resources()).toMatchObject({
      subscriptions: 0,
      views: 0,
      selections: 0,
      sourceWatches: 0,
      expiryTimers: 0,
      leases: 0,
      jobs: 0,
    });
    await expect(second.client.plugins!.list(workspaceId)).rejects.toThrow();
  }, 35_000);

  it("refreshes paired plugin views over TCP and retires the old frame, selection and stream on a grant change", async () => {
    const { f, workspaceId, operator, device, add } = await site();
    const other = await site();
    const hidden = await add("hidden");
    const one = await device(),
      two = await device();
    const phone = one.client;
    const api = phone.plugins!;
    const installationId = "builtin-changes-ranking";
    const scope = { workspaceId, installationId };
    const action = { ...scope, generation: 1, actionId: "open" };
    const start = { ...action, input: {}, resourceRefs: [] };
    const data = await api.list(workspaceId);
    expect(data).toMatchObject({ canManage: false, items: [{ installationId }] });
    await expect(api.list(hidden)).rejects.toThrow();
    await expect(one.connect(other.f.origin).plugins!.list(workspaceId)).rejects.toThrow();
    await expect(one.connect(f.origin, "unexpected-epoch").plugins!.list(workspaceId)).rejects.toThrow();
    await expect(phone.command("plugin.disable", { ...scope, expectedGeneration: 1 })).rejects.toMatchObject({
      status: 403,
    });
    const receipt = await phone.command("plugin.invoke", start);
    const runId = receipt.result!.runId!;
    await vi.waitFor(
      async () => expect(["queued", "running"]).not.toContain((await api.run(workspaceId, runId)).status),
      { timeout: 8000 },
    );
    const run = await api.run(workspaceId, runId);
    expect(run.diagnostic).toBeUndefined();
    expect(run.status).toBe("succeeded");
    expect(run.frame).toBeTruthy();
    expect(run.result).toMatchObject({ rows: [{ path: "staged.ts", area: "staged", lines: 1 }] });
    await expect(two.client.plugins!.run(workspaceId, runId)).rejects.toThrow();
    const toggle = run.frame?.root.kind === "panel" && run.frame.root.children[0];
    if (!toggle || toggle.kind !== "toggle") throw Error("Expected ranking toggle");
    const callback = {
      workspaceId,
      instance: runId,
      generation: 1,
      revision: run.frame!.revision,
      event: toggle.event,
      value: !toggle.checked,
    };
    expect((await two.client.command("plugin.input", callback)).status).toBe("rejected");
    expect((await phone.command("plugin.input", callback)).status).toBe("accepted");
    expect((await phone.command("plugin.input", callback)).error?.code).toBe("stale_frame");
    expect((await api.run(workspaceId, runId)).frame?.revision).toBe(callback.revision + 1);
    const selection = await phone.command("plugin.selection", { ...action, paths: ["staged.ts"] });
    const handle = selection.result!.handle!;
    const cursor = (await api.list(workspaceId)).seq;
    const stream = api.events(workspaceId, cursor, AbortSignal.timeout(8000));
    expect((await stream.next()).value).toMatchObject({ seq: cursor, events: [] });
    const end = stream.next();
    expect(f.host.devices.updateGrant(one.grant.id, { capabilities: ["read"] })).toBeTruthy();
    expect((await end).done).toBe(true);
    expect((await api.run(workspaceId, runId)).frame).toBeUndefined();
    expect((await phone.command("plugin.invoke", { ...start, resourceRefs: [handle] })).error?.code).toBe(
      "scope_changed",
    );
    const listing = await api.list(workspaceId);
    const resumed = api.events(workspaceId, listing.seq, AbortSignal.timeout(8000));
    try {
      await resumed.next();
      expect((await operator.command("plugin.disable", { ...scope, expectedGeneration: 1 })).status).toBe("accepted");
      const update = (await resumed.next()).value;
      expect(update?.events[0]).not.toHaveProperty("commandId");
      expect(update).toMatchObject({
        events: [{ type: "plugin.installation.changed", status: "disabled", revision: 2 }],
      });
      expect((await two.client.plugins!.list(workspaceId)).items[0]?.status).toBe("disabled");
      expect((await other.operator.plugins!.list(other.workspaceId)).items[0]?.status).toBe("active");
      const session = api.session;
      const ended = resumed.next();
      expect(f.host.devices.revoke(one.grant.id)).toBe(true);
      expect((await ended).done).toBe(true);
      await expect(api.list(workspaceId)).rejects.toThrow();
      expect(session.aborted).toBe(true);
      expect((await two.client.plugins!.list(workspaceId)).canManage).toBe(false);
    } finally {
      await resumed.return(undefined);
    }
  }, 35_000);

  it("delivers the approved older digest only to the authorized operator and replays no invocation after reconnect", async () => {
    const { workspaceId, operator, device, local } = await site();
    const second = local();
    const phone = (await device()).client;
    const phoneBefore = await phone.plugins!.list(workspaceId);
    const initial = await second.plugins!.list(workspaceId);
    const draftId = (await operator.command("plugin.draft.create", { workspaceId, title: "Review this version" }))
      .result!.draftId!;
    const checkpoint = async (baseRevision: number) => {
      const source = reviewSource(baseRevision === 0 ? "First" : "Second");
      const { blobId } = await operator.plugins!.upload(workspaceId, draftId, source);
      const saved = await operator.command("plugin.draft.checkpoint", {
        workspaceId,
        draftId,
        baseRevision,
        files: [{ path: "plugin.tsx", blobId }],
        deletes: [],
      });
      expect(saved.status).toBe("accepted");
      await vi.waitFor(
        async () => expect((await second.plugins!.draft(workspaceId, draftId)).previewRevision).toBe(baseRevision + 1),
        { timeout: 8000 },
      );
      return (await second.plugins!.draft(workspaceId, draftId)).previewDigest!;
    };
    const digest = await checkpoint(0);
    const latest = await checkpoint(1);
    expect(latest).not.toBe(digest);
    const proposal = await operator.command("plugin.propose", {
      workspaceId,
      draftId,
      digest,
      revision: 1,
      requestedActions: ["open"],
    });
    const approval = { workspaceId, digest, expectedGeneration: 0 };
    const prepared = await operator.command("plugin.prepare", {
      ...approval,
      proposalId: proposal.result!.proposalId!,
    });
    const input = { ...approval, operationId: prepared.result!.operationId! };
    const activated = await operator.command("plugin.activate", input);
    expect(activated.status).toBe("accepted");
    const reconnect = local();
    expect(await reconnect.command("plugin.activate", input, activated.commandId)).toEqual(activated);
    const changes = await reconnect.plugins!.changes(workspaceId, initial.seq);
    expect(changes.events.filter((e) => e.type === "plugin.installation.changed")).toHaveLength(1);
    expect((await second.plugins!.list(workspaceId)).items.find((i) => i.installationId === draftId)).toMatchObject({
      digest,
      generation: 1,
    });
    expect((await second.plugins!.draft(workspaceId, draftId)).previewDigest).toBe(latest);
    expect((await phone.plugins!.changes(workspaceId, phoneBefore.seq)).events).toEqual([]);
    expect((await phone.plugins!.list(workspaceId)).items.map((i) => i.installationId)).not.toContain(draftId);
    await expect(phone.plugins!.describe(workspaceId, draftId, "open")).rejects.toThrow();
    expect((await reconnect.plugins!.changes(workspaceId, changes.seq + 100)).reset).toBe(true);
  }, 30_000);
});

describe("Wave 4 Track A: Multi-Device Connectivity, Discovery, Scope Parity, Push, Step-Up & Continuity", () => {
  it("keeps browser sessions independent across two Hosts on the same hostname, reloading and restarting", async () => {
    const a = await startFixture();
    const b = await startFixture();
    expect(new URL(a.origin).hostname).toBe(new URL(b.origin).hostname);
    expect(new URL(a.origin).port).not.toBe(new URL(b.origin).port);
    const jar = new Map<string, string>();
    const remember = (header: string) => {
      const pair = header.split(";")[0]!;
      const eq = pair.indexOf("=");
      if (/;\s*Max-Age=0(?:;|$)/i.test(header)) jar.delete(pair.slice(0, eq));
      else jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    };
    const browserCookies = () => Array.from(jar, ([key, value]) => `${key}=${value}`).join("; ");
    const request = async (origin: string, path: string = Routes.snapshot, method = "GET") => {
      // Both test listeners are HTTP on 127.0.0.1 with host-only Path=/ cookies.
      // A single browser jar keys these cookies by name, independent of port.
      const cookie = browserCookies();
      const res = await fetch(origin + path, {
        method,
        headers: { origin, cookie, "content-type": "application/json", "sec-fetch-site": "same-origin" },
      });
      for (const header of res.headers.getSetCookie()) remember(header);
      await res.body?.cancel();
      return res.status;
    };
    remember((await pairBrowser(a.origin, a.operator, a.host)).cookie);
    expect(await request(a.origin)).toBe(200);
    expect(await request(b.origin)).toBe(401);
    const pairedB = await pairBrowser(b.origin, b.operator, b.host, browserCookies());
    remember(pairedB.cookie);
    expect([await request(b.origin), await request(a.origin), await request(b.origin)]).toEqual([200, 200, 200]);
    expect(jar.size).toBe(2);
    await a.stop();
    const restarted = await startFixture({ config: a.cfg });
    expect(restarted.host.hostId).toBe(a.host.hostId);
    expect(await request(restarted.origin)).toBe(200);
    expect(await request(restarted.origin, ConnectivityRoutes.browserLogout, "POST")).toBe(200);
    expect([await request(restarted.origin), await request(b.origin)]).toEqual([401, 200]);
    expect(jar.size).toBe(1);
    const self = b.host.auth.listBrowserSessions(pairedB.sessionId).find((session) => session.current);
    expect(self).toBeDefined();
    expect(await request(b.origin, `${ConnectivityRoutes.browserSessions}/${self!.id}`, "DELETE")).toBe(200);
    expect(jar.size).toBe(0);
    expect(b.host.auth.checkSession(pairedB.sessionId)).toBe(false);
  });

  it("migrates only pre-upgrade browser sessions from this Host without extending their lifetime", async () => {
    const cfg = makeConfig();
    mkdirSync(cfg.dataDir, { recursive: true });
    const db = openDb(join(cfg.dataDir, "host.db"));
    const createdAt = Date.now() - 86_400_000;
    const legacy = () => {
      const id = randomBytes(32).toString("base64url");
      const idHash = createHash("sha256").update(id).digest("hex");
      db.prepare("INSERT INTO browser_sessions (id_hash, created_at) VALUES (?, ?)").run(idHash, createdAt);
      return { id, idHash, cookie: `${LEGACY_SESSION_COOKIE}=${id}` };
    };
    const old = legacy();
    const toLogout = legacy();
    const toRevoke = legacy();
    const stale = legacy();
    db.close();

    const a = await startFixture({ config: cfg });
    const b = await startFixture();
    const name = a.host.auth.sessionCookieName;
    const get = async (origin: string, cookie: string, extra: Record<string, string> = {}) => {
      const res = await fetch(origin + ConnectivityRoutes.stepUpStatus, { headers: { origin, cookie, ...extra } });
      await res.body?.cancel();
      return { status: res.status, set: res.headers.getSetCookie() };
    };
    expect(await get(b.origin, old.cookie)).toEqual({ status: 401, set: [] });
    expect(await get(a.origin, old.cookie, { origin: b.origin })).toEqual({ status: 403, set: [] });
    expect(await get(a.origin, old.cookie, { authorization: "Bearer invalid" })).toEqual({ status: 401, set: [] });
    for (const invalid of ["", "invalid", "bad value"]) {
      expect(await get(a.origin, `${name}=${invalid}; ${old.cookie}`)).toEqual({ status: 401, set: [] });
    }

    // A second startup request may already be in flight before Set-Cookie reaches the browser.
    const secure = await a.app.request(`https://host.example${ConnectivityRoutes.stepUpStatus}`, {
      headers: { cookie: old.cookie, origin: "https://host.example" },
    });
    expect(secure.status).toBe(200);
    expect(secure.headers.getSetCookie()).toHaveLength(2);
    expect(secure.headers.getSetCookie().every((header) => header.includes("Secure"))).toBe(true);
    const { status, set } = await get(a.origin, old.cookie);
    expect(status).toBe(200);
    expect(set).toHaveLength(2);
    const scoped = set.find((header) => header.startsWith(`${name}=`))!;
    expect(scoped.startsWith(`${name}=${old.id};`)).toBe(true);
    expect(set.some((header) => header.startsWith(`${LEGACY_SESSION_COOKIE}=;`) && header.includes("Max-Age=0"))).toBe(
      true,
    );
    for (const header of set) {
      expect(["Path=/", "HttpOnly", "SameSite=Lax"].every((attr) => header.includes(attr))).toBe(true);
      expect(header.includes("Secure") || header.includes("Domain=")).toBe(false);
    }
    const seconds = Number(/Max-Age=(\d+)/i.exec(scoped)?.[1]);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(SESSION_MAX_AGE - 86_400);
    const scopedCookie = scoped.split(";", 1)[0]!;
    expect(await get(a.origin, scopedCookie)).toEqual({ status: 200, set: [] });
    expect(await get(a.origin, old.cookie)).toEqual({ status: 401, set: [] });
    expect(a.host.auth.listBrowserSessions(old.id).find((row) => row.current)?.createdAt).toBe(createdAt);

    const paired = await pairBrowser(a.origin, a.operator, a.host);
    const asOld = `${LEGACY_SESSION_COOKIE}=${paired.sessionId}`;
    expect((await get(a.origin, asOld)).status).toBe(401);
    const logout = await fetch(a.origin + ConnectivityRoutes.browserLogout, {
      method: "POST",
      headers: { cookie: toLogout.cookie, origin: a.origin, "content-type": "application/json" },
    });
    expect(await logout.json()).toMatchObject({ revoked: true });
    expect(logout.headers.getSetCookie().every((header) => header.includes("Max-Age=0"))).toBe(true);
    expect((await get(a.origin, toLogout.cookie)).status).toBe(401);
    expect(a.host.auth.revokeBrowserSession(toRevoke.idHash.slice(0, 16))).toBe(true);
    expect((await get(a.origin, toRevoke.cookie)).status).toBe(401);

    await a.stop();
    const next = await startFixture({ config: cfg });
    expect((await get(next.origin, scopedCookie)).status).toBe(200);
    expect((await get(next.origin, old.cookie)).status).toBe(401);
    expect((await get(next.origin, asOld)).status).toBe(401);
    expect((await get(next.origin, paired.cookie)).status).toBe(200);

    // A stale old login from this same Host must not silently reappear after logout.
    const mixedLogout = await fetch(next.origin + ConnectivityRoutes.browserLogout, {
      method: "POST",
      headers: { cookie: `${paired.cookie}; ${stale.cookie}`, origin: next.origin, "content-type": "application/json" },
    });
    expect(await mixedLogout.json()).toMatchObject({ revoked: true });
    expect((await get(next.origin, stale.cookie)).status).toBe(401);
    expect((await get(next.origin, scopedCookie)).status).toBe(200);
  });

  it("slides DeviceGrant expiresAt atomically on rotate() up to MAX_GRANT_LIFETIME (365 days)", async () => {
    const f = await startFixture();
    const wsId = f.host.repo.workspaces()[0]!.id;
    const t0 = 1_700_000_000_000;
    const { grant, token } = await pairDevice(f.host, {
      workspaceIds: [wsId],
      capabilities: ["read"],
      now: t0,
    });
    expect(grant.expiresAt).toBe(t0 + GRANT_TTL);

    // Rotate 10 days later -> extends to t0 + 40 days in both DB column and stored JSON
    const day = 24 * 60 * 60_000;
    const t1 = t0 + 10 * day;
    const token2 = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const rotated1 = f.host.devices.rotateWithGrant(grant.id, `Ramulus-Device ${token}`, token2, t1);
    expect(rotated1).not.toBeNull();
    expect(rotated1!.expiresAt).toBe(t1 + GRANT_TTL);

    // Verify check() succeeds past original t0 + GRANT_TTL because of sliding extension
    expect(f.host.devices.check(`Ramulus-Device ${token2}`, false, t0 + 35 * day)?.expiresAt).toBe(t1 + GRANT_TTL);

    // Rotate near the 365-day ceiling -> capped at t0 + MAX_GRANT_LIFETIME
    let currentToken = token2;
    for (let step = 1; step <= 13; step++) {
      const ts = t0 + step * 28 * day;
      if (ts >= t0 + MAX_GRANT_LIFETIME) break;
      const nextToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      const ok = f.host.devices.rotate(grant.id, `Ramulus-Device ${currentToken}`, nextToken, ts);
      expect(ok).toBe(true);
      currentToken = nextToken;
    }
    const nearEnd = t0 + 355 * day;
    const finalToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const rotatedFinal = f.host.devices.rotateWithGrant(
      grant.id,
      `Ramulus-Device ${currentToken}`,
      finalToken,
      nearEnd,
    );
    expect(rotatedFinal).not.toBeNull();
    expect(rotatedFinal!.expiresAt).toBe(t0 + MAX_GRANT_LIFETIME);
    expect(f.host.devices.liveGrant(grant.id, nearEnd)?.expiresAt).toBe(t0 + MAX_GRANT_LIFETIME);
    expect(f.host.devices.liveGrant(grant.id, t0 + MAX_GRANT_LIFETIME)).toBeNull();

    // HTTP /api/host/session/rotate keeps 204 status and advertises new expiry header
    const liveDevice = await pairDevice(f.host, { workspaceIds: [wsId], capabilities: ["read"] });
    const httpNextToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const rotateRes = await fetch(f.origin + HostAccessRoutes.rotate, {
      method: "POST",
      headers: liveDevice.headers,
      body: JSON.stringify({ token: httpNextToken }),
    });
    expect(rotateRes.status).toBe(204);
    expect(Number(rotateRes.headers.get("x-ramulus-grant-expires-at"))).toBeGreaterThanOrEqual(
      liveDevice.grant.expiresAt,
    );
  });

  it("grants granular remote scope parity for companion, plans, library, projects, and worktrees while preserving isolation", async () => {
    const f = await startFixture({ env: { PATH: process.env.PATH ?? "" } });
    const visibleDir = join(f.cfg.home, "visible-repo");
    const hiddenDir = join(f.cfg.home, "hidden-repo");
    mkdirSync(visibleDir, { recursive: true });
    mkdirSync(hiddenDir, { recursive: true });

    // Initialize real git repo for visibleDir so worktree.create executes end-to-end
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    execFileSync("git", ["init", "-b", "main"], { cwd: visibleDir, env: gitEnv });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: visibleDir, env: gitEnv });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: visibleDir, env: gitEnv });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: visibleDir, env: gitEnv });
    writeFileSync(join(visibleDir, "README.md"), "# Demo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: visibleDir, env: gitEnv });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: visibleDir, env: gitEnv });

    const visWsReceipt = await executeCommand(f.host, {
      type: "workspace.add",
      commandId: "cmd-add-vis-ws",
      projectId: null,
      path: visibleDir,
      name: "Visible Repo",
    });
    const visibleWsId = visWsReceipt.result!.workspaceId!;
    const visProjectId = f.host.repo.workspace(visibleWsId)!.projectId;

    const hidWsReceipt = await executeCommand(f.host, {
      type: "workspace.add",
      commandId: "cmd-add-hid-ws",
      projectId: null,
      path: hiddenDir,
      name: "Hidden Repo",
    });
    const hiddenWsId = hidWsReceipt.result!.workspaceId!;
    const hiddenProjectId = f.host.repo.workspace(hiddenWsId)!.projectId;

    // 1. Read-only device can inspect snapshot (including companions), but mutations are rejected (403)
    const limited = await pairDevice(f.host, {
      workspaceIds: [visibleWsId],
      capabilities: ["read"],
    });
    const limitedSnap = (await (
      await fetch(f.origin + Routes.snapshot, { headers: limited.headers })
    ).json()) as Snapshot;
    expect((limitedSnap.companions ?? []).length).toBeGreaterThanOrEqual(1);
    expect(
      (
        await fetch(f.origin + Routes.commands, {
          method: "POST",
          headers: limited.headers,
          body: JSON.stringify({
            type: "companion.matter.create",
            commandId: "cmd-lim-companion-1",
            companionId: "companion_any",
            title: "Denied Matter",
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(f.origin + Routes.commands, {
          method: "POST",
          headers: limited.headers,
          body: JSON.stringify({ type: "project.create", commandId: "cmd-lim-proj-1", name: "Denied" }),
        })
      ).status,
    ).toBe(403);

    // 2. Device WITH operate (workspace-scoped) + admin device (full scope) matrix verification
    const full = await pairDevice(f.host, {
      scope: "selected_workspaces",
      workspaceIds: [visibleWsId],
      capabilities: ["read", "operate"],
    });
    const adminDev = await pairDevice(f.host, {
      scope: "full",
      workspaceIds: [],
      capabilities: ["read", "operate", "admin"],
    });
    const sendCmd = async (cmd: Record<string, unknown>, headers = full.headers) => {
      const res = await fetch(f.origin + Routes.commands, {
        method: "POST",
        headers,
        body: JSON.stringify(cmd),
      });
      return { status: res.status, body: (await res.json()) as Receipt };
    };

    // Companion: included in snapshot, daily actions work, configure/register obey DeviceGrant tiers, deleteFiles=true is operator-only
    const fullSnap = (await (await fetch(f.origin + Routes.snapshot, { headers: full.headers })).json()) as Snapshot;
    expect((fullSnap.companions ?? []).length).toBeGreaterThanOrEqual(1);
    const primaryCompanionId = fullSnap.primaryCompanionId!;
    expect(primaryCompanionId).toBeTruthy();
    expect(
      (
        await sendCmd({
          type: "companion.configure",
          commandId: "cmd-companion-cfg-1",
          companionId: primaryCompanionId,
          patch: { name: "Remote Buddy" },
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "companion.matter.create",
          commandId: "cmd-companion-matter-1",
          companionId: primaryCompanionId,
          title: "Remote matter",
        })
      ).body.status,
    ).toBe("accepted");
    const createdCompanionRes = await sendCmd({
      type: "companion.create",
      commandId: "cmd-companion-create-1",
      name: "Remote Secondary",
      preset: "blank",
    });
    expect(createdCompanionRes.body.status).toBe("accepted");
    const createdCompanionId = createdCompanionRes.body.result!.companionId!;
    // Paired devices can never delete host files even with admin; operate-only cannot delete Companion
    expect(
      (
        await sendCmd({
          type: "companion.delete",
          commandId: "cmd-companion-del-operate-denied",
          companionId: createdCompanionId,
          deleteFiles: false,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await sendCmd(
          {
            type: "companion.delete",
            commandId: "cmd-companion-del-files-denied",
            companionId: createdCompanionId,
            deleteFiles: true,
          },
          adminDev.headers,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await sendCmd(
          {
            type: "companion.delete",
            commandId: "cmd-companion-del-ok",
            companionId: createdCompanionId,
            deleteFiles: false,
          },
          adminDev.headers,
        )
      ).body.status,
    ).toBe("accepted");

    expect(
      (
        await sendCmd({
          type: "companion.publish",
          commandId: "cmd-companiononly-pub-denied",
          companionId: primaryCompanionId,
          turnId: "turn_x",
          opId: "op_12345678",
          intent: "answer",
          text: "Should be blocked for devices",
        })
      ).status,
    ).toBe(403);

    // Plans: create/update/enable/setExecution/remove for visible workspace; hidden workspace rejected
    const spec = {
      title: "Daily summary",
      cadence: { kind: "daily" as const, hour: 9, minute: 0 },
      timeZone: "UTC",
      missedPolicy: "skip" as const,
      target: {
        kind: "new" as const,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto" as const,
        text: "Summarize status",
      },
    };
    const hiddenSched = await sendCmd({
      type: "schedule.create",
      commandId: "cmd-sched-hid-1",
      workspaceId: hiddenWsId,
      spec,
      enabled: true,
    });
    expect(hiddenSched.status).toBe(403);

    const createdSched = await sendCmd({
      type: "schedule.create",
      commandId: "cmd-sched-vis-1",
      workspaceId: visibleWsId,
      spec,
      enabled: true,
    });
    expect(createdSched.status).toBe(200);
    expect(createdSched.body.status).toBe("accepted");
    const scheduleId = createdSched.body.result!.scheduleId!;

    expect(
      (
        await sendCmd({
          type: "schedule.update",
          commandId: "cmd-sched-upd-1",
          scheduleId,
          revision: 1,
          spec: { ...spec, title: "Updated summary" },
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "schedule.enable",
          commandId: "cmd-sched-en-1",
          scheduleId,
          revision: 2,
          enabled: false,
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "schedule.setExecution",
          commandId: "cmd-sched-exec-1",
          scheduleId,
          revision: 3,
          allowed: false,
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "schedule.remove",
          commandId: "cmd-sched-rem-1",
          scheduleId,
          revision: 4,
        })
      ).body.status,
    ).toBe("accepted");

    // Library: add/update/setDisabled/target/targetBatch/remove work; hook & library.settings.update remain blocked
    const libAdd = await sendCmd({
      type: "library.add",
      commandId: "cmd-lib-add-1",
      resource: { kind: "instruction", name: "remote-style", text: "Be concise.", order: 0 },
    });
    expect(libAdd.status).toBe(200);
    expect(libAdd.body.status).toBe("accepted");
    const entryId = libAdd.body.result!.entryId!;

    expect(
      (
        await sendCmd({
          type: "library.update",
          commandId: "cmd-lib-upd-1",
          entryId,
          revision: 1,
          resource: { kind: "instruction", name: "remote-style", text: "Be super concise.", order: 1 },
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "library.setDisabled",
          commandId: "cmd-lib-dis-1",
          entryId,
          disabled: true,
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "library.target",
          commandId: "cmd-lib-tgt-1",
          entryId,
          target: { workspaceId: visibleWsId, executor: "codex" },
          enabled: true,
        })
      ).body.status,
    ).toBe("accepted");
    // Hidden workspace target is denied
    expect(
      (
        await sendCmd({
          type: "library.target",
          commandId: "cmd-lib-tgt-hid",
          entryId,
          target: { workspaceId: hiddenWsId, executor: "codex" },
          enabled: true,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await sendCmd({
          type: "library.targetBatch",
          commandId: "cmd-lib-batch-1",
          entryIds: [entryId],
          workspaceId: visibleWsId,
          executor: "codex",
          enabled: false,
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "library.remove",
          commandId: "cmd-lib-rem-1",
          entryId,
          revision: 5,
        })
      ).body.status,
    ).toBe("accepted");
    // library.settings.update remains operator-only
    expect(
      (
        await sendCmd({
          type: "library.settings.update",
          commandId: "cmd-lib-settings-1",
          settings: f.host.repo.librarySettings(),
        })
      ).status,
    ).toBe(403);
    // Hooks remain blocked for paired devices
    expect(
      (
        await sendCmd({
          type: "library.add",
          commandId: "cmd-lib-hook-1",
          resource: {
            kind: "hook",
            name: "evil-hook",
            event: "before-tool",
            command: "echo hi",
            matcher: "",
            timeout: 30,
          },
        })
      ).status,
    ).toBe(403);

    // Projects: create, rename visible/empty project, delete empty project; hidden project denied
    const projCreate = await sendCmd({
      type: "project.create",
      commandId: "cmd-proj-create-1",
      name: "Remote Project",
    });
    expect(projCreate.status).toBe(200);
    expect(projCreate.body.status).toBe("accepted");
    const createdProjectId = projCreate.body.result!.projectId!;

    const snapWithProj = (await (
      await fetch(f.origin + Routes.snapshot, { headers: full.headers })
    ).json()) as Snapshot;
    expect(snapWithProj.projects.some((p) => p.id === createdProjectId)).toBe(true);
    expect(snapWithProj.projects.some((p) => p.id === hiddenProjectId)).toBe(false);

    expect(
      (
        await sendCmd({
          type: "project.rename",
          commandId: "cmd-proj-ren-1",
          projectId: createdProjectId,
          name: "Renamed Remote Project",
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "project.rename",
          commandId: "cmd-proj-ren-vis",
          projectId: visProjectId,
          name: "Visible Renamed",
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "project.rename",
          commandId: "cmd-proj-ren-hid",
          projectId: hiddenProjectId,
          name: "Sneaky",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await sendCmd({
          type: "project.delete",
          commandId: "cmd-proj-del-1",
          projectId: createdProjectId,
        })
      ).body.status,
    ).toBe("accepted");

    // Selected-workspace device cannot cascade-delete a project that also contains an unauthorized workspace.
    const extraDir = join(f.cfg.home, "hidden-sibling");
    mkdirSync(extraDir, { recursive: true });
    const addSibling = await executeCommand(f.host, {
      type: "workspace.add",
      commandId: "cmd-add-hidden-sibling",
      projectId: visProjectId,
      path: extraDir,
      name: "Hidden Sibling",
    });
    expect(addSibling.status).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "project.delete",
          commandId: "cmd-proj-del-partial-scope",
          projectId: visProjectId,
        })
      ).status,
    ).toBe(403);
    expect(f.host.repo.project(visProjectId)).not.toBeNull();

    // Worktrees: worktree.create on visible workspace succeeds; hidden workspace and out-of-root explicit path denied
    const wtHidden = await sendCmd({
      type: "worktree.create",
      commandId: "cmd-wt-hid-1",
      sourceWorkspaceId: hiddenWsId,
      branch: "feat/hidden",
    });
    expect(wtHidden.status).toBe(403);

    const wtEscape = await sendCmd({
      type: "worktree.create",
      commandId: "cmd-wt-escape-1",
      sourceWorkspaceId: visibleWsId,
      branch: "feat/escape",
      path: join(f.cfg.home, "outside-wt"),
    });
    expect(wtEscape.status).toBe(403);

    const wtCreate = await sendCmd({
      type: "worktree.create",
      commandId: "cmd-wt-create-1",
      sourceWorkspaceId: visibleWsId,
      branch: "feat/remote-wt",
    });
    expect(wtCreate.status).toBe(200);
    expect(wtCreate.body.status).toBe("accepted");
    expect(wtCreate.body.result?.workspaceId).toBeTruthy();
  });

  it("allows paired registration and recovery with full scope and keeps recovery permissions separate", async () => {
    const fixture = await startFixture();
    const registrar = await pairDevice(fixture.host, { scope: "full", capabilities: ["admin"] });
    const readOnly = await pairDevice(fixture.host, { scope: "full", capabilities: ["read"] });
    const post = (headers: Record<string, string>, command: Record<string, unknown>) =>
      fetch(fixture.origin + Routes.commands, { method: "POST", headers, body: JSON.stringify(command) });
    const create = {
      type: "workspace.create",
      commandId: "paired-create",
      path: join(fixture.cfg.home, "new-workspace"),
      projectId: null,
      name: "New Workspace",
      mode: { kind: "empty", initGit: false },
    };
    expect((await post(readOnly.headers, create)).status).toBe(403);
    const created = await post(registrar.headers, create);
    expect(created.status).toBe(200);
    const receipt = (await created.json()) as Receipt;
    expect(receipt.status).toBe("accepted");
    const operation = fixture.host.repo.worktreeOp(receipt.result!.operationId!)!;
    expect(operation).toMatchObject({ kind: "workspace_create", status: "completed" });
    fixture.host.repo.write(() => fixture.host.repo.saveWorktreeOp({ ...operation, status: "unknown" }));

    const worktrees = await pairDevice(fixture.host, {
      scope: "selected_workspaces",
      workspaceIds: [receipt.result!.workspaceId!],
      capabilities: ["operate"],
    });
    const reconcile = { type: "workspace.reconcile", commandId: "paired-reconcile", operationId: operation.id };
    expect((await post(worktrees.headers, { ...reconcile, type: "worktree.reconcile" })).status).toBe(403);
    expect((await post(worktrees.headers, reconcile)).status).toBe(403);
    expect(await (await post(registrar.headers, reconcile)).json()).toMatchObject({
      status: "accepted",
      result: { operationId: operation.id, workspaceId: receipt.result!.workspaceId, status: "reconciled" },
    });
  });

  it("edits an existing device grant and enforces the same workspace bounds after the edit", async () => {
    const fixture = await startFixture();
    const makeWorkspace = async (name: string) => {
      const path = join(fixture.cfg.home, name);
      mkdirSync(path);
      const receipt = await executeCommand(fixture.host, {
        type: "workspace.add",
        commandId: `add-${name}`,
        projectId: null,
        path,
        name,
      });
      return receipt.result!.workspaceId!;
    };
    const allowed = await makeWorkspace("allowed");
    const hidden = await makeWorkspace("hidden");
    const device = await pairDevice(fixture.host, { workspaceIds: [allowed], capabilities: ["read"] });
    const rename = (workspaceId: string, name: string) =>
      fetch(fixture.origin + Routes.commands, {
        method: "POST",
        headers: device.headers,
        body: JSON.stringify({ type: "workspace.rename", commandId: `rename-${name}`, workspaceId, name }),
      });
    const edit = (headers: Record<string, string>, agentDispatchWorkspaceIds: string[]) =>
      fetch(fixture.origin + HostAccessRoutes.device(device.grant.id), {
        method: "PUT",
        headers,
        body: JSON.stringify({ capabilities: ["operate", "dispatch"], agentDispatchWorkspaceIds }),
      });
    expect((await fetch(fixture.origin + HostAccessRoutes.connections, { headers: device.headers })).status).toBe(403);
    expect((await rename(allowed, "before")).status).toBe(403);
    expect((await edit(device.headers, [allowed])).status).toBe(403);
    expect((await edit(fixture.operator, [hidden])).status).toBe(400);
    const result = await edit(fixture.operator, [allowed]);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      id: device.grant.id,
      workspaceIds: [allowed],
      agentDispatchWorkspaceIds: [allowed],
    });
    expect((await rename(hidden, "outside")).status).toBe(403);
    expect(await (await rename(allowed, "after")).json()).toMatchObject({ status: "accepted" });
    expect(fixture.host.repo.workspace(allowed)?.name).toBe("after");
  });

  it("enforces device workspace scope for Knowledge writes, indirect target IDs, and snapshots", async () => {
    const fixture = await startFixture();
    const prepareSpec = async (name: string) => {
      const path = join(fixture.cfg.home, name);
      mkdirSync(path);
      const workspace = await executeCommand(fixture.host, {
        type: "workspace.add",
        commandId: `knowledge-workspace-${name}`,
        projectId: null,
        path,
        name,
      });
      const workspaceId = workspace.result!.workspaceId!;
      const created = await executeCommand(fixture.host, {
        type: "spec.create",
        commandId: `spec-create-${name}`,
        scope: "project",
        projectId: null,
        workspaceId,
        storageKind: "in_repo",
        inRepoSubPath: "spec",
        title: `Spec ${name}`,
        template: "single",
        summary: "",
      });
      return { workspaceId, specId: created.result!.specId! };
    };
    const allowed = await prepareSpec("allowed");
    const hidden = await prepareSpec("hidden");
    const device = await pairDevice(fixture.host, { workspaceIds: [allowed.workspaceId], capabilities: ["operate"] });
    const send = (command: Record<string, unknown>, headers: HeadersInit = device.headers) =>
      fetch(fixture.origin + Routes.commands, { method: "POST", headers, body: JSON.stringify(command) });

    expect(
      (await send({ type: "spec.update", commandId: "hidden-update", specId: hidden.specId, title: "Nope" })).status,
    ).toBe(403);
    expect(
      (
        await send({
          type: "spec.create",
          commandId: "hidden-ws-create",
          scope: "project",
          workspaceId: hidden.workspaceId,
          title: "Wrong workspace",
        })
      ).status,
    ).toBe(403);
    expect(
      await (
        await send({
          type: "spec.update",
          commandId: "visible-update",
          specId: allowed.specId,
          title: "Allowed Updated",
        })
      ).json(),
    ).toMatchObject({ status: "accepted" });

    const snapshot = (await (
      await fetch(fixture.origin + Routes.snapshot, { headers: device.headers })
    ).json()) as Snapshot;
    expect(snapshot.specs?.map(({ id }) => id)).toEqual([allowed.specId]);
  });

  it("persists remote access config & 0o600 relay tokens, honors env locks, updates dynamic routes, and detects Tailscale/LAN", async () => {
    // 1. Unit test Tailscale detection & LAN IP enumeration
    const tsRunning = await detectTailscaleStatus({
      hostPort: 4317,
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: "studio-mac.tail999.ts.net.", Online: true },
            }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "8445": { HTTP: true } },
            Web: {
              "studio-mac.tail999.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
              "studio-mac.tail999.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:4317" } } },
              "studio-mac.tail999.ts.net:8445": { Handlers: { "/": { Proxy: "http://127.0.0.1:4317" } } },
            },
          }),
          stderr: "",
        };
      },
    });
    expect(tsRunning).toEqual({
      installed: true,
      running: true,
      dnsName: "studio-mac.tail999.ts.net",
      suggestedOrigin: "https://studio-mac.tail999.ts.net:8443",
      httpsServeActive: true,
    });

    const tsMissing = await detectTailscaleStatus({
      exec: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    });
    expect(tsMissing.installed).toBe(false);
    expect(tsMissing.running).toBe(false);

    const ips = listLanIps({
      lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: null }],
      en0: [
        { address: "192.168.10.5", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null },
      ],
      utun3: [{ address: "100.64.0.10", netmask: "255.192.0.0", family: "IPv4", mac: "", internal: false, cidr: null }],
      utun8: [{ address: "198.18.0.1", netmask: "255.254.0.0", family: "IPv4", mac: "", internal: false, cidr: null }],
      awdl0: [{ address: "169.254.1.2", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: null }],
    });
    expect(ips).toEqual(["192.168.10.5", "100.64.0.10"]);

    // 2. Persisted CRUD & dynamic route updates
    const cfg = makeConfig();
    const f1 = await startFixture({ config: cfg, routes: [] });
    const wsId = f1.host.repo.workspaces()[0]!.id;

    // Initial invite fails when no routes are configured
    expect(
      (
        await fetch(f1.origin + HostAccessRoutes.invitations, {
          method: "POST",
          headers: f1.operator,
          body: JSON.stringify({ workspaceIds: [wsId], capabilities: ["read"] }),
        })
      ).status,
    ).toBe(503);

    const regToken = "reg_secret_token_abcdefghijklmnopqrstuvwxyz123";
    const accToken = "acc_secret_token_zyxwvutsrqponmlkjihgfedcba987";

    const putRes = await fetch(f1.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f1.operator,
      body: JSON.stringify({
        lanEnabled: true,
        lanOrigin: "https://my-mac.local:4317/",
        tailscaleOrigin: "https://mac.tail1234.ts.net",
        relayMode: "self_hosted",
        relayUrl: "wss://relay.example.com",
        relayRegistrationToken: regToken,
        relayAccessToken: accToken,
        pushEnabled: true,
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    // Tokens MUST NEVER appear in API responses
    expect(putText).not.toContain(regToken);
    expect(putText).not.toContain(accToken);
    const updated = JSON.parse(putText) as RemoteAccessStatus;
    expect(updated.config).toEqual({
      lanEnabled: true,
      allowNatTraversal: true,
      lanOrigin: "https://my-mac.local:4317",
      tailscaleOrigin: "https://mac.tail1234.ts.net",
      relayMode: "self_hosted",
      relayUrl: "wss://relay.example.com",
      relayConfigured: true,
      pushGatewayUrl: OFFICIAL_PUSH_GATEWAY_URL,
      pushEnabled: true,
    });
    expect(updated.envLocked).toEqual({ lanOrigin: false, tailscaleOrigin: false, relay: false });

    // Token file exists with 0o600 permissions
    const tokenFile = join(cfg.dataDir, "relay-tokens.json");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(tokenFile, "utf8"))).toEqual({
      registrationToken: regToken,
      accessToken: accToken,
    });

    // Dynamic direct routes immediately enable invitation issuance!
    const inviteRes = await fetch(f1.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f1.operator,
      body: JSON.stringify({ workspaceIds: [wsId], capabilities: ["read"] }),
    });
    expect(inviteRes.status).toBe(200);
    const invite = (await inviteRes.json()) as HostInvitation;
    expect(invite.routes.map((r) => r.origin)).toEqual(["https://my-mac.local:4317", "https://mac.tail1234.ts.net"]);

    // Paired device can GET remote-access but gets 403 on PUT
    const device = await pairDevice(f1.host, { workspaceIds: [wsId], capabilities: ["read"] });
    const devGet = await fetch(f1.origin + ConnectivityRoutes.remoteAccess, { headers: device.headers });
    expect(devGet.status).toBe(200);
    expect(await devGet.text()).not.toContain(regToken);
    expect(
      (
        await fetch(f1.origin + ConnectivityRoutes.remoteAccess, {
          method: "PUT",
          headers: device.headers,
          body: JSON.stringify({ lanEnabled: false }),
        })
      ).status,
    ).toBe(403);

    // Official relay mode defaults to OFFICIAL_RELAY_URL when relayUrl is cleared
    const officialRes = await fetch(f1.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f1.operator,
      body: JSON.stringify({ relayMode: "official", relayUrl: null, allowNatTraversal: false }),
    });
    expect(officialRes.status).toBe(200);
    expect(((await officialRes.json()) as RemoteAccessStatus).config.relayUrl).toBe(OFFICIAL_RELAY_URL);
    await f1.stop();

    // 3. Restart with env overrides -> envLocked takes highest priority over persisted DB values
    const f2 = await startFixture({
      config: cfg,
      routes: [],
      env: {
        RAMULUS_LAN_ORIGIN: "https://env-locked.lan.invalid",
        RAMULUS_TAILSCALE_ORIGIN: "https://env-locked.ts.net",
        RAMULUS_RELAY_URL: "wss://env-relay.invalid",
      },
    });
    const getRes = await fetch(f2.origin + ConnectivityRoutes.remoteAccess, { headers: f2.operator });
    expect(getRes.status).toBe(200);
    const lockedStatus = (await getRes.json()) as RemoteAccessStatus;
    expect(lockedStatus.envLocked).toEqual({ lanOrigin: true, tailscaleOrigin: true, relay: true });
    expect(lockedStatus.config.lanOrigin).toBe("https://env-locked.lan.invalid");
    expect(lockedStatus.config.tailscaleOrigin).toBe("https://env-locked.ts.net");
    expect(lockedStatus.config.relayUrl).toBe("wss://env-relay.invalid");
    expect(lockedStatus.config.allowNatTraversal).toBe(false);
    expect(f2.host.remoteAccess.natTraversalSignal.aborted).toBe(true);

    expect(lockedStatus.config.lanEnabled).toBe(true);
    f2.host.remoteAccess.setLanActive(true);
    f2.host.remoteAccess.setRuntimeHooks({
      onLanEnabledChanged: (enabled) => f2.host.remoteAccess.setLanActive(enabled),
    });
    const disabled = await fetch(f2.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f2.operator,
      body: JSON.stringify({ lanEnabled: false }),
    });
    expect(disabled.status).toBe(200);
    const disabledStatus = (await disabled.json()) as RemoteAccessStatus;
    expect(disabledStatus.config.lanEnabled).toBe(false);
    expect(disabledStatus.lan.lanActive).toBe(false);
    expect(disabledStatus.config.lanOrigin).toBe("https://env-locked.lan.invalid");
  }, 20_000);

  it("supports private LAN HTTP routes, dynamic lanActive route emission, and strict Relay URL/token validation with live Relay status", async () => {
    const cfg = makeConfig();
    const f = await startFixture({ config: cfg, routes: [] });
    const wsId = f.host.repo.workspaces()[0]!.id;

    // 1. Fresh Host with no routes returns 503 with explicit no_reachable_routes code
    const initialInvite = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({ workspaceIds: [wsId], capabilities: ["read"] }),
    });
    expect(initialInvite.status).toBe(503);
    expect(((await initialInvite.json()) as { error: { code: string } }).error.code).toBe("no_reachable_routes");

    // 2. Public cleartext HTTP LAN origin is rejected; private LAN HTTP origin is accepted and immediately works in invitations
    const publicHttpRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ lanOrigin: "http://example.com:4317" }),
    });
    expect(publicHttpRes.status).toBe(400);
    expect(((await publicHttpRes.json()) as { error: { code: string } }).error.code).toBe("invalid_origin");

    const privateLanRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ lanOrigin: "http://192.168.1.22:4317" }),
    });
    expect(privateLanRes.status).toBe(200);
    const lanInviteRes = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({ workspaceIds: [wsId], capabilities: ["read"] }),
    });
    expect(lanInviteRes.status).toBe(200);
    const lanInvite = (await lanInviteRes.json()) as HostInvitation;
    expect(lanInvite.routes).toEqual([{ kind: "lan", origin: "http://192.168.1.22:4317" }]);

    // 3. Clearing explicit lanOrigin + toggling lanEnabled with active dynamic LAN listener auto-emits http://<lanIp>:<port>
    let lanHookCalls = 0;
    let relayHookCalls = 0;
    f.host.remoteAccess.setRuntimeHooks({
      onLanEnabledChanged: (enabled) => {
        lanHookCalls += 1;
        f.host.remoteAccess.setLanActive(enabled);
      },
      onRelayConfigChanged: () => {
        relayHookCalls += 1;
      },
    });
    const autoLanRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ lanEnabled: true, lanOrigin: null }),
    });
    expect(autoLanRes.status).toBe(200);
    const autoLanStatus = (await autoLanRes.json()) as RemoteAccessStatus;
    expect(lanHookCalls).toBe(1);
    expect(autoLanStatus.lan.lanActive).toBe(true);
    const autoInviteRes = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({ workspaceIds: [wsId], capabilities: ["read"] }),
    });
    expect(autoInviteRes.status).toBe(200);
    const autoInvite = (await autoInviteRes.json()) as HostInvitation;
    expect(autoInvite.routes[0]?.kind).toBe("lan");
    expect(autoInvite.routes[0]?.origin).toMatch(/^http:\/\/192\.168\.1\.42:\d+$/);

    // 3b. Per-invitation lanOrigin overrides the direct LAN address without changing Host defaults
    const overrideInviteRes = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({
        workspaceIds: [wsId],
        capabilities: ["read"],
        lanOrigin: "http://100.102.128.85:4317",
      }),
    });
    expect(overrideInviteRes.status).toBe(200);
    const overrideInvite = (await overrideInviteRes.json()) as HostInvitation;
    expect(overrideInvite.routes).toEqual([{ kind: "lan", origin: "http://100.102.128.85:4317" }]);

    // Public cleartext HTTP override is rejected with 400
    const badOverrideRes = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({
        workspaceIds: [wsId],
        capabilities: ["read"],
        lanOrigin: "http://example.com:4317",
      }),
    });
    expect(badOverrideRes.status).toBe(400);

    // 4. Relay URL validation accepts loopback ws:// and rejects non-loopback ws:// or invalid paths
    const badWsRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ relayMode: "self_hosted", relayUrl: "ws://relay.example.com" }),
    });
    expect(badWsRes.status).toBe(400);
    expect(((await badWsRes.json()) as { error: { code: string } }).error.code).toBe("invalid_relay_url");

    const badPathRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ relayMode: "self_hosted", relayUrl: "wss://relay.example.com/wrong" }),
    });
    expect(badPathRes.status).toBe(400);

    // Short / invalid Relay token rejected cleanly with invalid_relay_tokens
    const shortTokRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ relayRegistrationToken: "too-short" }),
    });
    expect(shortTokRes.status).toBe(400);
    expect(((await shortTokRes.json()) as { error: { code: string } }).error.code).toBe("invalid_relay_tokens");

    // Loopback ws:// + valid distinct tokens succeed and trigger dynamic onRelayConfigChanged hook
    const validReg = "reg_secret_token_abcdefghijklmnopqrstuvwxyz123";
    const validAcc = "acc_secret_token_zyxwvutsrqponmlkjihgfedcba987";
    const okRelayRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({
        relayMode: "self_hosted",
        relayUrl: "ws://127.0.0.1:4318",
        relayRegistrationToken: validReg,
        relayAccessToken: validAcc,
      }),
    });
    expect(okRelayRes.status).toBe(200);
    const okRelayStatus = (await okRelayRes.json()) as RemoteAccessStatus;
    expect(relayHookCalls).toBe(1);
    expect(okRelayStatus.config.relayConfigured).toBe(true);
    expect(okRelayStatus.relay?.state).toBe("connecting");
    expect(okRelayStatus.relay?.hostId).toBe(f.host.hostId);

    // Runtime Relay errors surface through GET /api/host/remote-access
    f.host.remoteAccess.setRelayStatus({
      state: "error",
      connected: false,
      error: "Relay authentication failed — verify Host ID and registration token",
      hostPublicKey: "pub_test_1",
    });
    const errStatus = (await (
      await fetch(f.origin + ConnectivityRoutes.remoteAccess, { headers: f.operator })
    ).json()) as RemoteAccessStatus;
    expect(errStatus.relay).toMatchObject({
      state: "error",
      connected: false,
      error: "Relay authentication failed — verify Host ID and registration token",
      hostPublicKey: "pub_test_1",
    });
  });

  it("prefers ordinary interfaces over container bridges and VPNs without losing virtual-only networks", () => {
    const nic = (address: string) => [
      { address, netmask: "255.255.255.0", family: "IPv4" as const, mac: "", internal: false, cidr: null },
    ];
    const virtual = {
      vmnet1: nic("192.168.2.1"),
      docker0: nic("172.17.0.1"),
      utun3: nic("192.168.1.1"),
      veth123: nic("192.168.2.1"),
    };
    const fallback = listLanIps(virtual);
    expect(fallback).toHaveLength(3);
    expect(listLanIps({ ...virtual, en0: nic("10.1.1.1"), wlan0: nic("192.168.2.1") })).toEqual([
      "192.168.2.1",
      "10.1.1.1",
      "192.168.1.1",
      "172.17.0.1",
    ]);
  });

  it("publishes only listening addresses and refreshes invites when the active interface set changes", async () => {
    const ips = ["192.168.1.22", "10.0.0.8", "100.102.128.85"];
    const { host, origin } = await startFixture({ routes: [], listLanIps: () => ips });
    const access = host.remoteAccess;
    const port = new URL(origin).port;
    const invite = () => host.devices.issue({ scope: "full", workspaceIds: [], capabilities: ["read"] })?.routes;
    await access.update({ lanEnabled: true });
    access.setLanActive(true, ["10.0.0.8"]);
    const wired = [{ kind: "lan", origin: `http://10.0.0.8:${port}` }];
    expect(invite()).toEqual(wired);
    expect((await access.getStatus()).lan.suggestedHttpUrls).toEqual([wired[0]!.origin]);
    access.setLanActive(true, ["192.168.1.22", "100.102.128.85"]);
    expect(invite()).toEqual([
      { kind: "lan", origin: `http://192.168.1.22:${port}` },
      { kind: "tailscale", origin: `http://100.102.128.85:${port}` },
    ]);
    access.setLanActive(false, []);
    expect(invite()).toBeUndefined();
    expect((await access.getStatus()).lan.suggestedHttpUrls).toEqual([]);
  });

  it("bundles multiple LAN IPs, Tailscale HTTPS + CGNAT IPv4, custom extraOrigins, and Relay into adaptive invitations with deduplicated paths", async () => {
    const cfg = makeConfig();
    const f = await startFixture({
      config: cfg,
      routes: [],
      listLanIps: () => ["192.168.1.22", "10.0.0.8", "100.102.128.85"],
    });
    f.host.remoteAccess.setRuntimeHooks({
      onLanEnabledChanged: (enabled) => {
        f.host.remoteAccess.setLanActive(enabled);
      },
    });
    const updateRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({
        lanEnabled: true,
        tailscaleOrigin: "https://mac.tail123.ts.net",
      }),
    });
    expect(updateRes.status).toBe(200);
    f.host.setRelayRoute({
      kind: "relay",
      origin: "wss://relay.example.test",
      hostPublicKey: "K".repeat(43),
      accessToken: "A".repeat(43),
    });

    const inviteRes = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({
        scope: "full",
        capabilities: ["read", "admin"],
        relay: true,
        extraOrigins: ["https://studio.example.com:4317"],
      }),
    });
    expect(inviteRes.status).toBe(200);
    const invite = (await inviteRes.json()) as HostInvitation;
    const port = new URL(f.origin).port;
    expect(invite.routes).toEqual([
      { kind: "lan", origin: `http://192.168.1.22:${port}` },
      { kind: "lan", origin: `http://10.0.0.8:${port}` },
      { kind: "lan", origin: "https://studio.example.com:4317" },
      { kind: "tailscale", origin: "https://mac.tail123.ts.net" },
      { kind: "tailscale", origin: `http://100.102.128.85:${port}` },
      {
        kind: "relay",
        origin: "wss://relay.example.test",
        hostPublicKey: "K".repeat(43),
        accessToken: "A".repeat(43),
      },
    ]);

    const previewRes = await fetch(f.origin + HostAccessRoutes.preview, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: invite.id, code: invite.code }),
    });
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as { scope: string; paths: string[] };
    expect(preview.scope).toBe("full");
    expect(preview.paths).toEqual(["lan", "tailscale", "relay"]);
  });

  it("dispatches strictly redacted pushes, suppresses active SSE streams, honors mutes/scope, and triggers on turn events", async () => {
    const sentRequests: Array<{
      url: string;
      body: { platform: string; token: string; payload: Record<string, unknown> };
    }> = [];
    const mockPushFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      sentRequests.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as {
          platform: string;
          token: string;
          payload: Record<string, unknown>;
        },
      });
      return new Response(JSON.stringify({ delivered: true, mode: "live" }), { status: 200 });
    }) as unknown as typeof fetch;

    const adapter = createControlledAdapter("codex");
    const f = await startFixture({ adapter, pushFetch: mockPushFetch });

    // Enable push with custom gateway URL
    await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ pushEnabled: true, pushGatewayUrl: "https://push.test.invalid" }),
    });

    const visibleWsId = f.host.repo.workspaces()[0]!.id;
    const hiddenDir = join(f.cfg.home, "secret-ws");
    mkdirSync(hiddenDir, { recursive: true });
    const hiddenWsId = (
      await executeCommand(f.host, {
        type: "workspace.add",
        commandId: "cmd-push-hid-ws",
        projectId: null,
        path: hiddenDir,
        name: "Secret WS",
      })
    ).result!.workspaceId!;

    const phoneA = await pairDevice(f.host, {
      name: "Phone A",
      workspaceIds: [visibleWsId],
      capabilities: ["read"],
    });
    const phoneHidden = await pairDevice(f.host, {
      name: "Phone Hidden Only",
      workspaceIds: [hiddenWsId],
      capabilities: ["read"],
    });

    // Register tokens via HTTP API
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.pushToken, {
          method: "POST",
          headers: phoneA.headers,
          body: JSON.stringify({
            platform: "ios",
            token: "apns-device-token-aaaa11112222",
            deviceLabel: "iPhone 16",
            mutedEvents: ["failed"],
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.pushToken, {
          method: "POST",
          headers: phoneHidden.headers,
          body: JSON.stringify({
            platform: "android",
            token: "fcm-device-token-bbbb33334444",
            deviceLabel: "Pixel",
          }),
        })
      ).status,
    ).toBe(200);

    // Create an agent whose title/prompt contains sensitive secrets
    const secretMarker = "sk-top-secret-key-999888777";
    const createAgent = await executeCommand(f.host, {
      type: "agent.create",
      commandId: "cmd-push-agent-1",
      workspaceId: visibleWsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: `Please rotate ${secretMarker} and deploy`,
      mentions: [],
    });
    expect(createAgent.result?.agentId).toBeTruthy();

    // 1. Dispatch while no SSE is open -> Phone A gets strictly redacted push; Phone Hidden is skipped.
    // Use a separate manual probe agent ID so the 3s push debounce does not suppress step 3b's live hook on agentId.
    const manualProbeAgentId = "a_push_manual_probe";
    const res1 = await f.host.push.dispatchAgentEvent("needs_approval", {
      hostId: f.host.hostId,
      agentId: manualProbeAgentId,
      agentTitle: `Rotate ${secretMarker}`,
      workspaceId: visibleWsId,
    });
    expect(res1.delivered).toBe(1);
    expect(res1.skippedUnauthorized).toBe(1);
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0]!.url).toBe("https://push.test.invalid/push/send");
    const payload = sentRequests[0]!.body.payload;
    expect(payload.deepLink).toBe(
      `ramulus://agent/${encodeURIComponent(f.host.hostId)}/${encodeURIComponent(manualProbeAgentId)}`,
    );
    expect(JSON.stringify(payload)).not.toContain(secretMarker);
    expect(JSON.stringify(payload)).not.toContain("Rotate");
    expect(payload.body).toBe("Approval needed");

    // 2. Muted event ("failed") is skipped for Phone A
    const resMuted = await f.host.push.dispatchAgentEvent("failed", {
      hostId: f.host.hostId,
      agentId: manualProbeAgentId,
      workspaceId: visibleWsId,
    });
    expect(resMuted.skippedMuted).toBe(1);
    expect(resMuted.delivered).toBe(0);

    // 3. Active SSE stream suppresses push until closed!
    const sse = await fetch(`${f.origin}/api/events?since=${f.host.repo.lastSeq()}`, { headers: phoneA.headers });
    const reader = sse.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    expect(f.host.push.hasActiveStream(phoneA.grant.id)).toBe(true);

    const resSuppressed = await f.host.push.dispatchAgentEvent("completed", {
      hostId: f.host.hostId,
      agentId: manualProbeAgentId,
      workspaceId: visibleWsId,
    });
    expect(resSuppressed.skippedActive).toBe(1);
    expect(resSuppressed.delivered).toBe(0);

    await reader.cancel();
    // Wait briefly for server-side SSE cleanup
    for (let i = 0; i < 40 && f.host.push.hasActiveStream(phoneA.grant.id); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(f.host.push.hasActiveStream(phoneA.grant.id)).toBe(false);

    // 3b. Live runtime hooks automatically trigger redacted pushes on approval & turn completion
    const session = await adapter.waitForSend(1);
    const countBeforeRuntime = sentRequests.length;
    session.emit({
      type: "permission.requested",
      requestId: "req-push-1",
      toolCallId: null,
      title: `Run secret command ${secretMarker}`,
      detail: `echo ${secretMarker}`,
      options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
    });
    for (let i = 0; i < 40 && sentRequests.length <= countBeforeRuntime; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sentRequests.length).toBe(countBeforeRuntime + 1);
    expect(sentRequests.at(-1)?.body.payload.event).toBe("needs_approval");
    expect(JSON.stringify(sentRequests.at(-1)?.body.payload)).not.toContain(secretMarker);

    session.emit({ type: "turn.done", status: "completed", message: null });
    for (let i = 0; i < 40 && sentRequests.length <= countBeforeRuntime + 1; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sentRequests.length).toBe(countBeforeRuntime + 2);
    expect(sentRequests.at(-1)?.body.payload.event).toBe("completed");
    expect(sentRequests.at(-1)?.body.payload.body).toBe("Task finished");

    // 4. Unregister token removes it cleanly
    const delRes = await fetch(f.origin + ConnectivityRoutes.pushToken, {
      method: "DELETE",
      headers: phoneA.headers,
      body: JSON.stringify({ token: "apns-device-token-aaaa11112222" }),
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, removed: true });
    expect(f.host.push.listTokens(phoneA.grant.id)).toHaveLength(0);
  });

  it("auto-elevates paired loopback browsers (with strict CSRF) and enforces 12-hour Step-Up for remote browsers", async () => {
    const f = await startFixture();
    const { cookie, sessionId } = await pairBrowser(f.origin, f.operator, f.host);
    const remoteHeaders = { cookie, "x-forwarded-for": "100.64.0.12" };

    // 0. Non-proxied loopback browser is automatically elevated (no 6-digit prompt needed on own machine),
    //    while cross-site CSRF is still strictly blocked (403).
    const loopbackStatus = (await (
      await fetch(f.origin + ConnectivityRoutes.stepUpStatus, { headers: { cookie } })
    ).json()) as StepUpStatus;
    expect(loopbackStatus).toEqual({ elevated: true, expiresAt: null, loopback: true });
    expect(
      (await fetch(f.origin + HostAccessRoutes.devices, { headers: { cookie, "sec-fetch-site": "same-origin" } }))
        .status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + HostAccessRoutes.devices, {
          headers: { cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).toBe(403);

    // 1. Un-elevated remote browser session gets 403 on Vault, Agent Software, Invitations, Pair Codes, and PUT Remote Access
    expect((await fetch(f.origin + AccountVaultRoutes.vaultCredentials, { headers: remoteHeaders })).status).toBe(403);
    expect((await fetch(f.origin + AgentSoftwareRoutes.list, { headers: remoteHeaders })).status).toBe(403);
    expect((await fetch(f.origin + HostAccessRoutes.devices, { headers: remoteHeaders })).status).toBe(403);
    expect(
      (
        await fetch(f.origin + Routes.pairCodes, {
          method: "POST",
          headers: { ...remoteHeaders, origin: f.origin, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
          method: "PUT",
          headers: { ...remoteHeaders, origin: f.origin, "content-type": "application/json" },
          body: JSON.stringify({ lanEnabled: true }),
        })
      ).status,
    ).toBe(403);

    // 2. Step-up status for remote browser is initially false
    const status0 = (await (
      await fetch(f.origin + ConnectivityRoutes.stepUpStatus, { headers: remoteHeaders })
    ).json()) as StepUpStatus;
    expect(status0).toEqual({ elevated: false, expiresAt: null, loopback: false });

    // 3. Cross-site CSRF attempt on step-up start is rejected with 403
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.stepUpStart, {
          method: "POST",
          headers: {
            cookie,
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.stepUpStart, {
          method: "POST",
          headers: {
            cookie,
            origin: f.origin,
            "sec-fetch-site": "cross-site",
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);

    // 4. Non-loopback start omits code inline; operator fetches 6-digit code via /step-up/pending
    const remoteStartRes = await f.app.request(`http://remote.example${ConnectivityRoutes.stepUpStart}`, {
      method: "POST",
      headers: {
        cookie,
        origin: "http://remote.example",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(remoteStartRes.status).toBe(200);
    const remoteStarted = (await remoteStartRes.json()) as StepUpStartResult;
    expect(remoteStarted.code).toBeUndefined();

    // Start a fresh remote challenge and retrieve code via local operator
    const freshStartRes = await fetch(f.origin + ConnectivityRoutes.stepUpStart, {
      method: "POST",
      headers: { ...remoteHeaders, origin: f.origin, "content-type": "application/json" },
      body: "{}",
    });
    expect(freshStartRes.status).toBe(200);
    expect(((await freshStartRes.json()) as StepUpStartResult).code).toBeUndefined();
    const pendingCodes = (await (
      await fetch(f.origin + ConnectivityRoutes.stepUpPending, { headers: f.operator })
    ).json()) as Array<{ code: string }>;
    const freshCode = pendingCodes[0]!.code;
    expect(freshCode).toMatch(/^\d{6}$/);

    // Wrong code fails with 401
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.stepUpVerify, {
          method: "POST",
          headers: { ...remoteHeaders, origin: f.origin, "content-type": "application/json" },
          body: JSON.stringify({ code: "000000" === freshCode ? "111111" : "000000" }),
        })
      ).status,
    ).toBe(401);

    // Correct code succeeds & elevates session for 12 hours
    const verifyRes = await fetch(f.origin + ConnectivityRoutes.stepUpVerify, {
      method: "POST",
      headers: {
        ...remoteHeaders,
        origin: f.origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ code: freshCode }),
    });
    expect(verifyRes.status).toBe(200);
    const verified = (await verifyRes.json()) as StepUpStatus;
    expect(verified.elevated).toBe(true);
    expect(verified.expiresAt).toBeGreaterThan(Date.now() + 11 * 60 * 60_000);

    // Single-use: reusing the same code fails with 401
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.stepUpVerify, {
          method: "POST",
          headers: { ...remoteHeaders, origin: f.origin, "content-type": "application/json" },
          body: JSON.stringify({ code: freshCode }),
        })
      ).status,
    ).toBe(401);

    // 5. Same-origin elevated remote browser CAN now access Vault, Agent Software, Devices, Pair Codes, and Remote Access PUT
    expect(
      (
        await fetch(f.origin + AccountVaultRoutes.vaultCredentials, {
          headers: { ...remoteHeaders, "sec-fetch-site": "same-origin" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + AgentSoftwareRoutes.list, {
          headers: { ...remoteHeaders, "sec-fetch-site": "same-origin" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + HostAccessRoutes.devices, {
          headers: { ...remoteHeaders, "sec-fetch-site": "same-origin" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + Routes.pairCodes, {
          method: "POST",
          headers: {
            ...remoteHeaders,
            origin: f.origin,
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
          method: "PUT",
          headers: {
            ...remoteHeaders,
            origin: f.origin,
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ lanEnabled: true }),
        })
      ).status,
    ).toBe(200);

    // 6. Cross-site CSRF attempt even while elevated is strictly blocked (403)!
    expect(
      (
        await fetch(f.origin + AccountVaultRoutes.vaultCredentials, {
          headers: { ...remoteHeaders, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(f.origin + Routes.pairCodes, {
          method: "POST",
          headers: { ...remoteHeaders, origin: "https://evil.example", "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403);

    // 7. Step-up elevation expires after 12 hours
    const afterExpiry = f.host.auth.isStepUpElevated(sessionId, Date.now() + STEP_UP_ELEVATION_TTL_MS + 1000);
    expect(afterExpiry).toEqual({ elevated: false, expiresAt: null });

    // 8. Rate-limiting on startStepUp
    const pair2 = await pairBrowser(f.origin, f.operator, f.host);
    const t = Date.now();
    for (let i = 0; i < 5; i++) {
      expect(f.host.auth.startStepUp(pair2.sessionId, { now: t + i }).ok).toBe(true);
    }
    expect(f.host.auth.startStepUp(pair2.sessionId, { now: t + 10 })).toEqual({ ok: false, reason: "rate_limited" });
  });

  it("retires draft routes while preserving scoped read anchors and recent tabs", async () => {
    const cfg = makeConfig();
    const f1 = await startFixture({ config: cfg });
    const visWsId = f1.host.repo.workspaces()[0]!.id;
    const hidDir = join(cfg.home, "hidden-cont");
    mkdirSync(hidDir, { recursive: true });
    const hidWsId = (
      await executeCommand(f1.host, {
        type: "workspace.add",
        commandId: "cmd-cont-hid-ws",
        projectId: null,
        path: hidDir,
        name: "Hidden Cont",
      })
    ).result!.workspaceId!;

    const visAgentId = (
      await executeCommand(f1.host, {
        type: "agent.create",
        commandId: "cmd-cont-vis-agent",
        workspaceId: visWsId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Visible agent",
        mentions: [],
      })
    ).result!.agentId!;
    const hidAgentId = (
      await executeCommand(f1.host, {
        type: "agent.create",
        commandId: "cmd-cont-hid-agent",
        workspaceId: hidWsId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Hidden agent",
        mentions: [],
      })
    ).result!.agentId!;

    const device = await pairDevice(f1.host, { workspaceIds: [visWsId], capabilities: ["read"] });
    const retired = "/api/continuity/drafts";
    for (const headers of [device.headers, f1.bearer]) {
      for (const query of ["", "?compact=1&deferHeavy=1"]) {
        const response = await fetch(`${f1.origin}/api/snapshot${query}`, { headers });
        expect(response.status).toBe(200);
        expect(await response.json()).not.toHaveProperty("syncedDrafts");
      }
      expect((await fetch(f1.origin + retired, { headers })).status).toBe(404);
      for (const method of ["GET", "PUT", "DELETE"]) {
        const response = await fetch(`${f1.origin + retired}/agent/${visAgentId}`, { method, headers });
        expect(response.status).toBe(404);
      }
    }

    // Read anchor CRUD & scoping
    const putAnchor = await fetch(f1.origin + ConnectivityRoutes.readAnchor(visAgentId), {
      method: "PUT",
      headers: device.headers,
      body: JSON.stringify({ lastReadTurnId: "turn-42" }),
    });
    expect(putAnchor.status).toBe(200);
    expect(await putAnchor.json()).toMatchObject({ agentId: visAgentId, lastReadTurnId: "turn-42" });
    expect(
      (await fetch(f1.origin + ConnectivityRoutes.readAnchor(hidAgentId), { headers: device.headers })).status,
    ).toBe(404);

    // Recent tabs CRUD & scoping (scoped device cannot see or overwrite hidden workspace tabs)
    const now = Date.now();
    await fetch(f1.origin + ConnectivityRoutes.recentTabs, {
      method: "PUT",
      headers: f1.bearer,
      body: JSON.stringify([
        {
          key: "tab-vis",
          kind: "agent",
          title: "Visible Chat",
          workspaceId: visWsId,
          updatedAt: now,
          deviceName: "Mac",
        },
        {
          key: "tab-hid",
          kind: "agent",
          title: "Hidden Chat",
          workspaceId: hidWsId,
          updatedAt: now - 1,
          deviceName: "Mac",
        },
      ]),
    });

    const devTabs = (await (
      await fetch(f1.origin + ConnectivityRoutes.recentTabs, { headers: device.headers })
    ).json()) as Array<{ key: string }>;
    expect(devTabs.map((t) => t.key)).toEqual(["tab-vis"]);

    // Scoped device writing hidden workspace tab is rejected (403)
    expect(
      (
        await fetch(f1.origin + ConnectivityRoutes.recentTabs, {
          method: "PUT",
          headers: device.headers,
          body: JSON.stringify([
            {
              key: "tab-sneak",
              kind: "agent",
              title: "Sneak",
              workspaceId: hidWsId,
              updatedAt: now,
              deviceName: "Phone",
            },
          ]),
        })
      ).status,
    ).toBe(403);

    // Scoped device updating its visible tab preserves hidden workspace tab for operator
    expect(
      (
        await fetch(f1.origin + ConnectivityRoutes.recentTabs, {
          method: "PUT",
          headers: device.headers,
          body: JSON.stringify([
            {
              key: "tab-vis-2",
              kind: "file",
              title: "README.md",
              workspaceId: visWsId,
              updatedAt: now + 5,
              deviceName: "Phone",
            },
          ]),
        })
      ).status,
    ).toBe(200);

    await f1.stop();
    const f2 = await startFixture({ config: cfg });

    expect(
      await (await fetch(f2.origin + ConnectivityRoutes.readAnchor(visAgentId), { headers: f2.bearer })).json(),
    ).toMatchObject({
      agentId: visAgentId,
      lastReadTurnId: "turn-42",
    });
    const allTabs = (await (
      await fetch(f2.origin + ConnectivityRoutes.recentTabs, { headers: f2.bearer })
    ).json()) as Array<{ key: string }>;
    expect(allTabs.map((t) => t.key).sort()).toEqual(["tab-hid", "tab-vis-2"]);
  }, 20_000);

  it("caches Tailscale detection within TTL, deduplicates concurrent /api/remote-access reads, and refreshes on ?fresh=1 or Tailscale update", async () => {
    let clock = 1_700_000_000_000;
    let probeCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const f = await startFixture({
      now: () => clock,
      detectTailscale: async () => {
        const call = ++probeCount;
        if (call === 1) await firstGate;
        return {
          installed: true,
          running: true,
          dnsName: `mac-${call}.tail.ts.net`,
          suggestedOrigin: `https://mac-${call}.tail.ts.net`,
          httpsServeActive: true,
        };
      },
    });

    // Two concurrent requests share one in-flight Tailscale probe.
    const req1 = fetch(f.origin + ConnectivityRoutes.remoteAccess, { headers: f.operator });
    const req2 = fetch(f.origin + ConnectivityRoutes.remoteAccess, { headers: f.operator });
    await vi.waitFor(() => expect(probeCount).toBe(1));
    releaseFirst();
    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(((await res1.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-1.tail.ts.net");
    expect(((await res2.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-1.tail.ts.net");
    expect(probeCount).toBe(1);

    // Subsequent read within 15s TTL reuses cached Tailscale status without re-probing.
    clock += 5_000;
    const res3 = await fetch(f.origin + ConnectivityRoutes.remoteAccess, { headers: f.operator });
    expect(((await res3.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-1.tail.ts.net");
    expect(probeCount).toBe(1);

    // Explicit ?fresh=1 bypasses the TTL cache.
    const resFresh = await fetch(`${f.origin}${ConnectivityRoutes.remoteAccess}?fresh=1`, { headers: f.operator });
    expect(((await resFresh.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-2.tail.ts.net");
    expect(probeCount).toBe(2);

    // After TTL expires (>15s), normal read re-probes automatically.
    clock += 16_000;
    const resExpired = await fetch(f.origin + ConnectivityRoutes.remoteAccess, { headers: f.operator });
    expect(((await resExpired.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-3.tail.ts.net");
    expect(probeCount).toBe(3);

    // Updating tailscaleOrigin invalidates the cached probe immediately.
    const putRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ tailscaleOrigin: "https://mac-4.tail.ts.net" }),
    });
    expect(putRes.status).toBe(200);
    expect(((await putRes.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-4.tail.ts.net");
    expect(probeCount).toBe(4);
  });

  it("recommends an unused Tailscale HTTPS Serve port & command and enables Serve via operator-only POST /tailscale/serve", async () => {
    const tsNoServe = await detectTailscaleStatus({
      hostPort: 4317,
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: "macbook.tail99.ts.net.", Online: true },
            }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "8445": { HTTPS: true } },
            Web: {
              "macbook.tail99.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8766" } } },
              "macbook.tail99.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8231" } } },
              "macbook.tail99.ts.net:8445": { Handlers: { "/": { Proxy: "https+insecure://127.0.0.1:47990" } } },
            },
          }),
          stderr: "",
        };
      },
    });
    expect(tsNoServe).toEqual({
      installed: true,
      running: true,
      dnsName: "macbook.tail99.ts.net",
      suggestedOrigin: null,
      httpsServeActive: false,
      recommendedServePort: 8444,
      recommendedServeCommand: "tailscale serve --bg --https=8444 http://127.0.0.1:4317",
    });

    let serveActive = false;
    const serveCalls: string[][] = [];
    const f = await startFixture({
      routes: [],
      detectTailscale: async () => {
        const boundPort = Number(new URL(f.origin).port);
        return serveActive
          ? {
              installed: true,
              running: true,
              dnsName: "macbook.tail99.ts.net",
              suggestedOrigin: "https://macbook.tail99.ts.net:8444",
              httpsServeActive: true,
            }
          : {
              installed: true,
              running: true,
              dnsName: "macbook.tail99.ts.net",
              suggestedOrigin: null,
              httpsServeActive: false,
              recommendedServePort: 8444,
              recommendedServeCommand: `tailscale serve --bg --https=8444 http://127.0.0.1:${boundPort}`,
            };
      },
      execTailscale: async (_file, args) => {
        serveCalls.push([...args]);
        serveActive = true;
        return { stdout: "Serve started", stderr: "" };
      },
    });
    const boundPort = Number(new URL(f.origin).port);
    const wsId = f.host.repo.workspaces()[0]!.id;

    // Non-operator paired device gets 403 operator_required
    const device = await pairDevice(f.host, {
      workspaceIds: [wsId],
      capabilities: ["read", "operate"],
      lanOrigin: f.origin,
    });
    const devRes = await fetch(f.origin + ConnectivityRoutes.tailscaleServe, {
      method: "POST",
      headers: { ...device.headers, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(devRes.status).toBe(403);
    expect(serveCalls).toHaveLength(0);

    // Local operator enables Tailscale HTTPS Serve in 1 click
    const opRes = await fetch(f.origin + ConnectivityRoutes.tailscaleServe, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({}),
    });
    expect(opRes.status).toBe(200);
    const enabled = (await opRes.json()) as RemoteAccessStatus;
    expect(serveCalls).toEqual([["serve", "--bg", "--https=8444", `http://127.0.0.1:${boundPort}`]]);
    expect(enabled.tailscale.httpsServeActive).toBe(true);
    expect(enabled.tailscale.suggestedOrigin).toBe("https://macbook.tail99.ts.net:8444");
    expect(enabled.config.tailscaleOrigin).toBe("https://macbook.tail99.ts.net:8444");

    // Calling again when Serve is already active is idempotent and does not re-run `tailscale serve`
    const repeatRes = await fetch(f.origin + ConnectivityRoutes.tailscaleServe, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({}),
    });
    expect(repeatRes.status).toBe(200);
    expect(serveCalls).toHaveLength(1);

    // When Tailscale is not installed, returns 400 tailscale_not_installed
    const fMissing = await startFixture({
      detectTailscale: async () => ({
        installed: false,
        running: false,
        dnsName: null,
        suggestedOrigin: null,
        httpsServeActive: false,
      }),
    });
    const missingRes = await fetch(fMissing.origin + ConnectivityRoutes.tailscaleServe, {
      method: "POST",
      headers: fMissing.operator,
      body: JSON.stringify({}),
    });
    expect(missingRes.status).toBe(400);
    expect(((await missingRes.json()) as { error: { code: string } }).error.code).toBe("tailscale_not_installed");
  });

  it("auto-migrates legacy pre-v22 capabilities in vault host-connections on startup and GET /api/host/connections", async () => {
    const sharedConfig = makeConfig();
    const first = await startFixture({ config: sharedConfig });
    const legacyState = {
      revision: 2,
      hosts: [
        {
          binding: {
            hostId: "remote_host_legacy",
            dataEpoch: "epoch_legacy",
            publicKey: "pubKey_legacy",
            name: "Legacy Peer",
            routes: [{ kind: "lan", origin: "http://192.168.1.50:4317" }],
            grant: {
              id: "grant_legacy",
              name: "This Mac",
              expiresAt: Date.now() + 60_000,
              scope: "all_workspaces",
              workspaceIds: [],
              capabilities: ["read", "run", "answer", "computer.control", "manage_auth"],
              devicePublicKey: "devPub_legacy",
              paths: ["lan"],
              revokedAt: null,
            },
            token: "D".repeat(43),
            mode: "auto",
          },
          enabled: true,
        },
      ],
      reviews: [],
    };
    first.host.vault.setInternalSecret("host-connections", "state", JSON.stringify(legacyState));

    // GET /api/host/connections must normalize legacy capabilities instead of throwing ZodError (500).
    const getRes = await fetch(first.origin + HostAccessRoutes.connections, { headers: first.operator });
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as {
      revision: number;
      hosts: Array<{ binding: { grant: { capabilities: string[] } } }>;
    };
    expect(body.revision).toBe(2);
    expect(body.hosts[0]?.binding.grant.capabilities).toEqual(["read", "operate", "computer", "admin"]);

    // Re-seed legacy payload and restart Host on the same dataDir to verify startup auto-migration.
    first.host.vault.setInternalSecret("host-connections", "state", JSON.stringify(legacyState));
    await first.stop();

    const restarted = await startFixture({ config: sharedConfig });
    expect(restarted.host.health.issues().some((issue) => issue.code === "corrupt_host_connections")).toBe(false);
    const afterRestartRes = await fetch(restarted.origin + HostAccessRoutes.connections, {
      headers: restarted.operator,
    });
    expect(afterRestartRes.status).toBe(200);
    const afterRestartBody = (await afterRestartRes.json()) as {
      hosts: Array<{ binding: { grant: { capabilities: string[] } } }>;
    };
    expect(afterRestartBody.hosts[0]?.binding.grant.capabilities).toEqual(["read", "operate", "computer", "admin"]);
  });

  it("gates >5 MiB file-preview auto-loads on Free Relay surface until ?allowLarge=1 is confirmed", async () => {
    const fixture = await startFixture({
      routes: [
        { kind: "lan", origin: "https://initial.lan.invalid" },
        {
          kind: "relay",
          origin: "wss://relay.ramulus.app",
          hostPublicKey: "K".repeat(43),
          accessToken: "A".repeat(43),
        },
      ],
    });
    // Seed a 6 MiB dummy .mp4 file inside a real added workspace (with canonical path).
    const wsDir = join(fixture.cfg.home, "relay-media-ws");
    mkdirSync(wsDir, { recursive: true });
    const added = await executeCommand(fixture.host, {
      type: "workspace.add",
      commandId: "cmd-add-relay-media-ws",
      projectId: null,
      path: wsDir,
      name: "Relay Media WS",
    });
    const mediaWsId = added.result!.workspaceId!;
    const mediaWs = fixture.host.repo.workspace(mediaWsId)!;
    const bigFile = join(mediaWs.path, "demo-relay-large.mp4");
    writeFileSync(bigFile, Buffer.alloc(6 * 1024 * 1024, 0x41));

    // Mark Host's remoteAccess as official free-tier Relay mode so freeRelay guardrails apply,
    // and issue a Relay-authorized device grant to call the Relay surface (createApp(host, { relay: true })).
    await fixture.host.remoteAccess.update({
      relayMode: "official",
      relayUrl: "wss://relay.ramulus.app",
      relayAccessToken: "A".repeat(43),
      relayRegistrationToken: "R".repeat(43),
    });
    const paired = await pairDevice(fixture.host, {
      name: "Relay Test Phone",
      scope: "full",
      capabilities: ["read"],
      relay: true,
    });
    const relayApp = createApp(fixture.host, { relay: true });
    const deviceHeaders = paired.headers;

    // Large HTML must use the same confirmation flow, even when fetched as an original.
    const htmlBytes = 6 * 1024 * 1024;
    writeFileSync(join(mediaWs.path, "report.html"), Buffer.alloc(htmlBytes, 0x41));
    const get = (path: string) =>
      relayApp.fetch(new Request(`https://ramulus-host.invalid${path}`, { headers: deviceHeaders }));
    const preview = await get(`${Routes.file(mediaWsId)}?path=report.html&preview=text`);
    expect(preview.status).toBe(200);
    const file = FileContent.parse(await preview.json());
    expect(file).toMatchObject({ size: htmlBytes, truncated: true });
    expect(file.previewTail).toBeUndefined();
    const original = `${Routes.filePreview(mediaWsId)}?path=report.html&download=1`;
    const blocked = await get(original);
    expect(blocked.status).toBe(413);
    expect(await blocked.json()).toMatchObject({ error: { code: "relay_large_media" } });
    const allowed = await get(`${original}&allowLarge=1`);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("content-length")).toBe(String(htmlBytes));
    await allowed.body?.cancel();

    const gatedRes = await relayApp.fetch(
      new Request(
        `https://ramulus-host.invalid/api/workspaces/${encodeURIComponent(mediaWsId)}/file-preview?path=demo-relay-large.mp4`,
        { headers: deviceHeaders },
      ),
    );
    expect(gatedRes.status).toBe(413);
    const gatedBody = (await gatedRes.json()) as { error: { code: string; size: number } };
    expect(gatedBody.error.code).toBe("relay_large_media");
    expect(gatedBody.error.size).toBe(6 * 1024 * 1024);

    const playbackUrl = `https://ramulus-host.invalid${Routes.filePlayback(mediaWsId)}?path=demo-relay-large.mp4`;
    for (const suffix of ["&largeOnly=1", "&part=0&etag=stale"]) {
      const response = await relayApp.fetch(new Request(playbackUrl + suffix, { headers: deviceHeaders }));
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ error: { code: "relay_large_media" } });
    }
    const stale = await relayApp.fetch(
      new Request(`${playbackUrl}&allowLarge=1&part=1&etag=stale`, { headers: deviceHeaders }),
    );
    expect(stale.status).toBe(409);

    // Explicitly confirming with ?allowLarge=1 streams the file cleanly.
    const confirmedRes = await relayApp.fetch(
      new Request(
        `https://ramulus-host.invalid/api/workspaces/${encodeURIComponent(mediaWsId)}/file-preview?path=demo-relay-large.mp4&allowLarge=1`,
        { headers: deviceHeaders },
      ),
    );
    expect(confirmedRes.status).toBe(200);
    expect(confirmedRes.headers.get("content-length")).toBe(String(6 * 1024 * 1024));
    await confirmedRes.body?.cancel();
  });
});
