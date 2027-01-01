import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createAgentAdapters } from "@ramulus/agents";
import {
  createHostClient,
  inspectHostInvitation,
  newAccountCommandId,
  newCommandId,
  prepareDeviceRedemption,
  redeemHostInvitation,
} from "@ramulus/client";
import {
  type AccountPoolPolicy,
  type AccountSummary,
  AccountVaultRoutes,
  AgentFailure,
  type AgentProfile,
  type HostCredential,
  poolModelCooldowns,
  quotaHeadroom,
  type RateLimitWindowView,
  Routes,
  SCHEDULE_ACCOUNT_REVIEW,
  SystemDoctorRoutes,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountPoolService } from "./agents/account-pools.ts";
import { Executors } from "./application/agents/executors.ts";
import { activeLibraryProfile } from "./application/agents/library-account.ts";
import { buildRedactedNotificationCopy } from "./connections/push.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function waitUntil(predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startPoolFixture(
  opts: {
    executor?: string;
    home?: string;
    adapter?: ReturnType<typeof createControlledAdapter>;
    resumeDelay?: number;
    scheduleNow?: () => number;
  } = {},
) {
  const executor = opts.executor ?? "codex";
  // A paired device can only operate on a registered, canonical workspace path.
  const home = realpathSync(opts.home ?? mkdtempSync(join(tmpdir(), "ramulus-pools-")));
  if (!opts.home) {
    cleanup.push(() => rm(home, { recursive: true, force: true, maxRetries: 1 }));
  }
  const adapter = opts.adapter ?? createControlledAdapter(executor);
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Account Pool Fixture",
    },
    {
      adapters: [adapter],
      ...(opts.scheduleNow ? { scheduling: { now: opts.scheduleNow } } : {}),
      ...(opts.resumeDelay === undefined
        ? {}
        : {
            autoResume: {
              graceDelayMs: opts.resumeDelay,
              liveBackoffMs: [opts.resumeDelay],
              staggerMs: 0,
              crashLoopWindowMs: 0,
            },
          }),
      probeOnStart: false,
      routes: [{ kind: "lan", origin: "https://host.invalid" }],
      env: { PATH: "", HOME: home },
    },
  );
  const closeHost = () => host.close();
  cleanup.push(closeHost);
  await host.executors.refresh();

  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  const closeServer = () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  };
  cleanup.push(closeServer);
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  const origin = `http://127.0.0.1:${addr.port}`;
  const client = createHostClient({ baseUrl: origin, token: host.token });
  if (!client.profiles || !client.vault || !client.bindings || !client.pools) {
    throw new Error("Expected operator client sub-APIs");
  }
  const opClient = {
    ...client,
    profiles: client.profiles,
    vault: client.vault,
    bindings: client.bindings,
    pools: client.pools,
  };
  const wsId = host.repo.workspaces()[0]?.id;
  if (!wsId) throw new Error("Missing workspace");
  async function bindDefaultPool(poolId: string) {
    await opClient.bindings.upsert({
      executor,
      scope: { kind: "executor_default" },
      target: { kind: "account_pool", poolId },
    });
    // A default binding change invalidates readiness and starts a background probe.
    await waitUntil(() => host.executors.info(executor)?.readiness.status === "ready", 4000, "pool executor ready");
  }
  const authorizeTeam = (profiles: AgentProfile[], key?: HostCredential): AccountPoolPolicy => {
    host.repo.write(() => {
      for (const profile of profiles) {
        host.repo.saveAgentProfile({
          ...profile,
          lastAccountSummary: {
            id: profile.id,
            provider: executor === "claude" ? "anthropic" : "openai",
            source: "isolated_profile",
            authKind: "subscription_oauth",
            status: "active",
            isActive: true,
            organizationId: "team",
            stableIdentity: true,
            email: null,
            displayName: profile.name,
            plan: "Team",
            orgOrWorkspace: "Team",
            endpoint: null,
            expiresAt: null,
            rateLimits: {
              windows: [{ id: "hour", label: "Hour", usedPercent: 61, resetsAt: null }],
              ordinaryUsageAllowed: true,
              spendControlReached: false,
              updatedAt: Date.now(),
            },
          },
        });
      }
      if (key) {
        const verified = {
          ...key,
          billingEvidence: { kind: "metered" as const, revision: key.configRevision!, subject: "fixture-paid" },
          organizationId: "team",
          verifyStatus: "ok" as const,
          lastVerifiedAt: Date.now(),
        };
        host.repo.saveVaultCredential(verified);
      }
    });
    return {
      scope: { kind: "workspace", workspaceId: wsId },
      allowUnknownQuota: false,
      paidFallbacks: key ? [{ credentialId: key.id, revision: key.configRevision ?? null }] : [],
      contextTransfer: [
        ...profiles.map((profile) => ({
          categories: [
            "conversation",
            "tools",
            "attachments",
            "orchestration",
          ] as import("@ramulus/core").AccountTransferCategory[],
          targetKey: `profile:${profile.id}`,
          revision: profile.configRevision ?? null,
        })),
        ...(key
          ? [
              {
                targetKey: `cred:${key.id}`,
                revision: key.configRevision ?? null,
                categories: [
                  "conversation",
                  "tools",
                  "attachments",
                  "orchestration",
                ] as import("@ramulus/core").AccountTransferCategory[],
              },
            ]
          : []),
      ],
    };
  };
  return {
    home,
    host,
    adapter,
    origin,
    client: opClient,
    wsId,
    closeHost,
    closeServer,
    bindDefaultPool,
    authorizeTeam,
  };
}

function finishTurn(session: ReturnType<typeof createControlledAdapter>["sessions"][number], text: string) {
  session.emit({ type: "text.delta", key: "m1", delta: text });
  session.emit({ type: "text.done", key: "m1", text });
  session.emit({ type: "turn.done", status: "completed", message: null });
}

async function startResumablePool(
  maxSwitchesPerTurn = 1,
  authorizeTransfer = true,
  conversationOnly = false,
  sendAck?: Promise<void>,
) {
  const fixture = await startPoolFixture({ resumeDelay: 60_000 });
  const { client, wsId, adapter } = fixture;
  if (sendAck) {
    const start = adapter.start.bind(adapter);
    adapter.start = async (options) => {
      const session = await start(options);
      const send = session.send.bind(session);
      session.send = async (input) => {
        await send(input);
        await sendAck;
      };
      return session;
    };
  }
  const profiles = [];
  for (const name of ["First", "Second", "Third"]) {
    profiles.push(await client.profiles.create({ name, executor: "codex", mode: "managed", cloneBaseConfig: false }));
  }
  const policy = fixture.authorizeTeam(profiles);
  if (conversationOnly)
    policy.contextTransfer = policy.contextTransfer.map((row) => ({ ...row, categories: ["conversation"] }));
  const pool = await client.pools.create({
    executor: "codex",
    name: "Recovery",
    policy: authorizeTransfer ? policy : { ...policy, contextTransfer: [] },
    strategy: "priority",
    members: profiles.map((profile, priority) => ({
      target: { kind: "isolated_profile", profileId: profile.id },
      enabled: true,
      priority,
      label: profile.name,
    })),
    autoSwitchOnRateLimit: authorizeTransfer,
    autoSwitchOnAuthFailure: false,
    maxSwitchesPerTurn,
  });
  const created = await client.command("agent.create", {
    workspaceId: wsId,
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "ask",
    authBindingOverride: { kind: "account_pool", poolId: pool.id },
    parentId: null,
    text: "Continue the report",
    mentions: [],
  });
  const agentId = created.result?.agentId;
  if (!agentId) throw new Error("Missing agent");
  const first = await adapter.waitForSend(1);
  expect(first.options.env?.CODEX_HOME).toBe(profiles[0]?.directory);
  return { ...fixture, agentId, first, pool, profiles };
}

async function reviewedSend(
  client: Awaited<ReturnType<typeof startPoolFixture>>["client"],
  agentId: string,
  text: string,
) {
  const input = { agentId, text, mentions: [], mode: "queue" as const };
  const review = await client.command("agent.send", input);
  expect(review.error?.code, JSON.stringify(review)).toBe("handoff_confirmation_required");
  return client.command(
    "agent.send",
    { ...input, accountTransferConsent: { reviewCommandId: review.commandId } },
    review.result!.confirmCommandId!,
  );
}

/** Exercise the production Codex JSON-RPC reader using only a fixture executable. */
function codexQuotaReader(home: string, ordinary: number, spark: number, denied = false) {
  const binary = join(home, "fixture-codex");
  const response = {
    ...(denied ? { ordinaryUsageAllowed: false } : {}),
    rateLimits: { limitId: "codex", primary: { usedPercent: ordinary, windowDurationMins: 300 } },
    rateLimitsByLimitId: {
      spark: { limitId: "spark", primary: { usedPercent: spark, windowDurationMins: 10080 } },
    },
  };
  writeFileSync(
    binary,
    `#!/usr/bin/env node
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { method, id } = JSON.parse(line);
      if (id == null) return;
      const result = method === "initialize" ? { userAgent: "fixture" } : ${JSON.stringify(response)};
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });`,
    { mode: 0o700 },
  );
  const env = { HOME: home, PATH: dirname(process.execPath), RAMULUS_AGENT_CODEX_BIN: binary };
  const reader = createAgentAdapters({ env }).find((item) => item.id === "codex")!.auth!;
  return () => reader.readRateLimits!(env);
}

async function startMeteredPool() {
  const fixture = await startPoolFixture();
  const { host, client, adapter, wsId } = fixture;
  const profile = await client.profiles.create({
    name: "Subscription",
    executor: "codex",
    mode: "managed",
    cloneBaseConfig: false,
  });
  const key = await client.vault.create({
    label: "Metered",
    kind: "api_key",
    provider: "openai",
    secrets: { apiKey: "fixture-key" },
  });
  const pool = host.accountPools.create({
    name: "Paid fallback",
    executor: "codex",
    policy: fixture.authorizeTeam([profile], key),
    autoSwitchOnRateLimit: true,
    members: [
      { target: { kind: "isolated_profile", profileId: profile.id } },
      { target: { kind: "host_credential", credentialId: key.id } },
    ],
  });
  const send = (model: string | null = null) =>
    client.command("agent.create", {
      workspaceId: wsId,
      executor: "codex",
      model,
      effort: null,
      permissionMode: "ask",
      authBindingOverride: { kind: "account_pool", poolId: pool.id },
      parentId: null,
      text: "Summarize",
      mentions: [],
    });
  const paidCalls = () => {
    const sessions = adapter.sessions.filter((session) => session.options.env?.OPENAI_API_KEY);
    return { starts: sessions.length, sends: sessions.flatMap((session) => session.sent).length };
  };
  return { ...fixture, profile, key, pool, send, paidCalls };
}

async function startScheduledPool() {
  const fixture = await startResumablePool();
  const { agentId, first, client, host, adapter, wsId } = fixture;
  await client.command("agent.rename", { agentId, title: "Private report for member@example.invalid" });
  finishTurn(first, "Done");
  await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
  const created = await client.command("schedule.create", {
    workspaceId: wsId,
    enabled: true,
    spec: {
      title: "Private report for member@example.invalid",
      timeZone: "UTC",
      cadence: { kind: "hourly", minute: 0 },
      missedPolicy: "skip",
      target: { kind: "agent", agentId, text: "Summarize confidential.txt" },
    },
  });
  const scheduleId = created.result!.scheduleId!;
  const receipt = await client.command("schedule.run", { scheduleId, revision: 1 });
  const runId = receipt.result!.runId!;
  const run = () => host.scheduler.getRun(runId)!;
  await waitUntil(() => run().status === "running" && adapter.sessions.flatMap((session) => session.sent).length === 2);
  return { ...fixture, scheduleId, runId, run, scheduled: adapter.sessions.at(-1)! };
}

describe("Account Pools, Sticky Leases, Auto-Failover, Context Handoff, and Security", () => {
  it("revalidates warm full and deferred snapshots when only pool data or member health changes", async () => {
    const { host, client } = await startPoolFixture();
    const { repo } = host;
    const profile = await client.profiles.create({
      name: "Primary",
      executor: "codex",
      mode: "managed",
      cloneBaseConfig: false,
    });
    const check = async () => {
      const authoritative = await client.pools.list();
      const full = await client.snapshot();
      const accounts = await client.snapshotSections!(["accounts"]);
      const deferred = await client.snapshotDeferred!();
      expect(full.accountPools).toEqual(authoritative);
      expect(accounts.accountPools).toEqual(authoritative);
      expect(deferred.accountPools).toEqual(authoritative);
    };
    await check();
    const pool = await client.pools.create({
      executor: "codex",
      name: "Original",
      members: [{ target: { kind: "isolated_profile", profileId: profile.id }, priority: 0, enabled: true }],
    });
    await check();
    const memberId = pool.members[0]!.id;
    const now = Date.now();
    const health = {
      poolId: pool.id,
      memberId,
      status: "cooling_down" as const,
      cooldownUntil: now + 60_000,
      lastErrorCode: "rate_limited",
      lastErrorMessage: null,
      lastRateLimitedAt: now,
      consecutiveFailures: 1,
      lastUsedAt: null,
      updatedAt: now,
    };
    repo.write(() => repo.saveAccountPoolMemberHealth(health));
    await check();
    repo.write(() =>
      repo.saveAccountPoolMemberHealth({
        ...health,
        status: "invalid",
        cooldownUntil: null,
        lastErrorCode: "auth_required",
        updatedAt: now + 1,
      }),
    );
    await check();
    repo.write(() => repo.clearAccountPoolMemberHealth(pool.id, memberId));
    await check();
    // Direct writes don't pass through the HTTP update handler's extra invalidation.
    repo.write(() => repo.saveAccountPool({ ...pool, name: "Changed" }));
    await check();
    repo.write(() => repo.deleteAccountPool(pool.id));
    await check();
    await check();
  });

  it.each(["start", "send", "event"])("settles both rejected pool attempts once at %s", async (stage) => {
    const fixture = await startPoolFixture();
    const { client, wsId, host, adapter } = fixture;
    const profiles = [];
    for (const name of ["A", "B"]) {
      profiles.push(await client.profiles.create({ name, executor: "codex", mode: "managed", cloneBaseConfig: false }));
    }
    const pool = await client.pools.create({
      executor: "codex",
      name: "Rejected accounts",
      members: profiles.map((profile, priority) => ({
        target: { kind: "isolated_profile", profileId: profile.id },
        priority,
        enabled: true,
      })),
      policy: fixture.authorizeTeam(profiles),
      autoSwitchOnAuthFailure: true,
    });
    if (stage !== "event") {
      await client.bindings.upsert({
        executor: "codex",
        scope: { kind: "workspace", workspaceId: wsId },
        target: { kind: "account_pool", poolId: pool.id },
      });
    }
    const start = adapter.start.bind(adapter);
    const attempts: (string | undefined)[] = [];
    adapter.start = async (opts) => {
      attempts.push(opts.env?.CODEX_HOME);
      if (stage === "start") throw new AgentFailure("auth_required", "Sign in required");
      const session = await start(opts);
      if (stage === "send")
        session.send = async () => {
          throw new AgentFailure("auth_required", "Sign in required");
        };
      return session;
    };
    const created = await client.command("agent.create", {
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      ...(stage === "event" ? { authBindingOverride: { kind: "account_pool" as const, poolId: pool.id } } : {}),
      parentId: null,
      text: "Report",
      mentions: [],
    });
    const id = created.result!.agentId!;
    if (stage === "event") {
      for (const n of [1, 2])
        (await adapter.waitForSend(n)).emit({
          type: "error",
          code: "auth_required",
          message: "Sign in required",
          retryable: false,
        });
    }
    await waitUntil(() => host.repo.agent(id)?.state === "failed");
    expect(attempts).toEqual(profiles.map((profile) => profile.directory));
    expect(host.repo.turns(id)).toHaveLength(1);
    expect(host.repo.latestTurn(id)?.accountAttempts).toMatchObject(
      pool.members.map(({ id }) => ({ memberId: id, outcome: "failed", reason: "auth_required" })),
    );
    expect(host.repo.items(id).filter((item) => item.kind === "error")).toHaveLength(1);
    expect(host.runtime.isActive(id)).toBe(false);
  });

  it("settles once and pauses the queue if member health cannot be recorded", async () => {
    const { host, agentId, adapter, first, client } = await startResumablePool();
    await client.command("agent.send", { agentId, text: "After review", mode: "queue", mentions: [] });
    const record = vi.spyOn(host.accountPools, "recordFailure").mockImplementationOnce(() => {
      throw new Error("Member health unavailable");
    });
    try {
      first.emit({ type: "error", code: "rate_limited", message: "Account rate limit", retryable: true });
      await waitUntil(() => host.repo.agent(agentId)?.state === "failed");
      expect(record).toHaveBeenCalledTimes(1);
      expect(adapter.sessions).toHaveLength(1);
      expect(host.runtime.isActive(agentId)).toBe(false);
      expect(host.repo.turns(agentId)).toMatchObject([{ status: "failed" }]);
      expect(host.repo.pendingFollowUps(agentId)).toMatchObject([{ text: "After review", afterTurnId: null }]);
    } finally {
      record.mockRestore();
    }
  });

  it("replays both acknowledged corrections, mentions and attachments in submission order", async () => {
    const { first, client, wsId, agentId, host, adapter } = await startResumablePool();
    const names = ["summary.txt", "appendix.txt"];
    for (const name of names) {
      const attachment = await host.attachments.createAsync(wsId, {
        kind: "file",
        name,
        mime: "text/plain",
        bytes: Buffer.from(name),
      });
      const receipt = await client.command("agent.send", {
        agentId,
        text: `Include ${name}`,
        mentions: [{ kind: "file", ref: name, label: name }],
        attachments: [attachment],
        mode: "steer",
      });
      expect(receipt.status).toBe("accepted");
    }
    expect(first.steered).toHaveLength(2);
    first.emit({ type: "error", code: "rate_limited", message: "429 account limit", retryable: true });
    const retry = (await adapter.waitForSend(2)).sent[0]!;
    expect(retry.text).toMatch(/Continue the report[\s\S]*Include summary\.txt[\s\S]*Include appendix\.txt/);
    expect(retry.mentions.map((mention) => mention.ref)).toEqual(names);
    expect(retry.attachments?.map((item) => item.name)).toEqual(names);
    expect(host.repo.turns(agentId)).toHaveLength(1);
  });

  it.each(["attachment", "completed tool"])(
    "keeps the original lease and budget if a conversation grant excludes the %s",
    async (kind) => {
      const { first, host, client, agentId, adapter, wsId } = await startResumablePool(1, true, true);
      const lease = host.repo.agent(agentId)?.poolLease;
      expect(lease?.switchCount).toBe(0);
      if (kind === "attachment") {
        const attachment = await host.attachments.createAsync(wsId, {
          kind: "file",
          name: "source.txt",
          mime: "text/plain",
          bytes: Buffer.from("source only"),
        });
        const receipt = await client.command("agent.send", {
          agentId,
          text: "Include the file",
          mentions: [],
          attachments: [attachment],
          mode: "steer",
        });
        expect(receipt.status).toBe("accepted");
        expect(first.steered).toHaveLength(1);
      } else {
        first.emit({
          type: "tool.started",
          callId: "work",
          toolKind: "edit",
          title: "Edit document",
          input: {},
          locations: [],
        });
        first.emit({
          type: "tool.done",
          callId: "work",
          status: "completed",
          output: "Done",
          exitCode: 0,
          diffs: null,
        });
      }
      first.emit({ type: "error", code: "rate_limited", message: "Account limit", retryable: true });
      await waitUntil(() => host.repo.agent(agentId)?.state === "failed");
      expect(host.repo.agent(agentId)?.poolLease).toEqual(lease);
      expect(host.repo.turns(agentId)).toMatchObject([
        { status: "failed", accountAttempts: [{ outcome: "failed", reason: "rate_limited" }] },
      ]);
      expect(host.repo.pendingCarriedContext(agentId)).toBeFalsy();
      expect(adapter.sessions).toHaveLength(1);
      // The controlled session records steering alongside the original send.
      expect(first.sent.map((entry) => entry.text)).toEqual(
        kind === "attachment" ? ["Continue the report", "Include the file"] : ["Continue the report"],
      );
    },
  );

  it("waits for a delivery decision when the rate limit races an in-flight correction", async () => {
    const { first, client, agentId, host, adapter } = await startResumablePool();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const steer = vi.fn(() => pending);
    first.steer = steer;
    const receipt = client.command("agent.send", { agentId, text: "Only the table", mentions: [], mode: "steer" });
    await waitUntil(() => steer.mock.calls.length === 1);
    first.emit({ type: "error", code: "rate_limited", message: "429 account limit", retryable: true });
    await waitUntil(() => host.repo.agent(agentId)?.state === "unknown");
    release();
    await receipt;
    expect(adapter.sessions).toHaveLength(1);
    expect(host.repo.latestTurn(agentId)?.status).toBe("unknown");
  });

  it("never lets an earlier success clear the later account cooldown", async () => {
    const { first, client, agentId, host, wsId, adapter, pool } = await startResumablePool();
    await client.command("agent.create", {
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      authBindingOverride: { kind: "account_pool", poolId: pool.id },
      parentId: null,
      text: "New turn",
      mentions: [],
    });
    const newer = await adapter.waitForSend(2);
    newer.emit({
      type: "error",
      code: "rate_limited",
      message: "Account rate limit",
      retryAfterSec: 600,
      retryable: true,
    });
    await adapter.waitForSend(3);
    const health = () => host.accountPools.get(pool.id)?.health?.[pool.members[0]!.id];
    const cooling = health();
    expect(cooling?.status).toBe("cooling_down");
    expect(cooling?.cooldownUntil).toBe(cooling!.updatedAt + 600_000);
    finishTurn(first, "Older result");
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
    expect(health()).toEqual(cooling);
  });

  it.each([
    new AgentFailure("rate_limited", "Error 503: Retry-After: 60", true),
    new AgentFailure("rate_limited", "529 overloaded", true),
    new AgentFailure("rate_limited", "429 service-wide rate limit", true),
    new AgentFailure("rate_limited", "HTTP 429 global usage limit exceeded across all tenants", true, {
      nativeCode: "usageLimitExceeded",
    }),
    new AgentFailure("auth_required", "403 Forbidden"),
    new AgentFailure("billing_required", "Budget exceeded"),
    new AgentFailure("rate_limited", "Retry-After: 60", true),
    new AgentFailure("rate_limited", "HTTP 429", true),
    new AgentFailure("rate_limited", "Rate limit", true),
    new AgentFailure("billing_required", "Maximum budget of $2.00 reached", false, {
      nativeCode: "error_max_budget_usd",
    }),
    new AgentFailure("billing_required", "Reached maximum budget limit for this session"),
  ])("keeps the original member and never spends on $message", async (failure) => {
    const { host, adapter, pool, send, paidCalls } = await startMeteredPool();
    const agentId = (await send()).result!.agentId!;
    const first = await adapter.waitForSend(1);
    const before = host.accountPools.get(pool.id)?.health;
    expect(host.accountPools.plan(pool).eligible.map((entry) => entry.billing)).toEqual(["subscription", "metered"]);
    first.emit({ ...failure.toEvent(), retryAfterSec: 60 });
    await waitUntil(() => host.repo.latestTurn(agentId)?.status === "failed" || adapter.sessions.length > 1);
    expect(adapter.sessions).toHaveLength(1);
    expect(first.sent).toHaveLength(1);
    expect(paidCalls()).toEqual({ starts: 0, sends: 0 });
    expect(host.accountPools.get(pool.id)?.health).toEqual(before);
  });

  it("accepts a structured usage rejection with a generic display message", async () => {
    const { adapter, send, paidCalls } = await startMeteredPool();
    await send();
    const first = await adapter.waitForSend(1);
    first.emit(new AgentFailure("rate_limited", "Rate limit", true, { nativeCode: "usageLimitExceeded" }).toEvent());
    await waitUntil(() => paidCalls().sends === 1);
    expect(paidCalls()).toEqual({ starts: 1, sends: 1 });
  });

  it("requires an authorized path for new automatic switches while allowing degraded allocation-only pools", async () => {
    const { host, pool } = await startResumablePool(1, false);
    for (const toggle of ["autoSwitchOnRateLimit", "autoSwitchOnAuthFailure"] as const) {
      expect(() =>
        host.accountPools.update(pool.id, { expectedRevision: pool.configRevision, [toggle]: true }),
      ).toThrow(expect.objectContaining({ code: "no_backup" }));
    }
    expect(host.accountPools.plan(pool).eligible).toHaveLength(3);
    expect(host.accountPools.get(pool.id)?.autoSwitchOnRateLimit).toBe(false);
  });

  it("checks switch coverage against the preview model without overriding the model of future turns", async () => {
    const { host, client, pool, profiles } = await startResumablePool();
    const disabled = await client.pools.update(pool.id, {
      autoSwitchOnRateLimit: false,
      expectedRevision: pool.configRevision,
    });
    host.repo.write(() => {
      for (const { id } of profiles) {
        const profile = host.repo.agentProfile(id)!;
        host.repo.saveAgentProfile({
          ...profile,
          lastAccountSummary: {
            ...profile.lastAccountSummary!,
            rateLimits: {
              ordinaryUsageAllowed: null,
              spendControlReached: false,
              updatedAt: Date.now(),
              windows: [
                { id: "main", scope: "ordinary", label: "5h", usedPercent: 100, resetsAt: null },
                { id: "spark", modelFamily: "spark", label: "Spark", usedPercent: 12, resetsAt: null },
              ],
            },
          },
        });
      }
    });
    const common = { autoSwitchOnRateLimit: true, expectedRevision: disabled.configRevision };
    await expect(client.pools.update(pool.id, common)).rejects.toMatchObject({ status: 400 });
    const updated = await client.pools.update(pool.id, { ...common, previewModel: "spark" });
    expect(updated.autoSwitchOnRateLimit).toBe(true);
    expect(host.repo.accountPool(pool.id)).not.toHaveProperty("previewModel");
    expect(host.accountPools.plan(updated, { model: "gpt-5" }).eligible).toHaveLength(0);
    expect(
      host.accountPools.plan(updated, { model: "spark" }).eligible.map((candidate) => candidate.remaining),
    ).toEqual([88, 88, 88]);
  });

  it("keeps an existing switch setting when the only transfer path becomes unavailable", async () => {
    const { host, pool } = await startResumablePool();
    const updated = host.accountPools.update(pool.id, {
      expectedRevision: pool.configRevision,
      policy: { ...pool.policy!, contextTransfer: [] },
    });
    expect(updated.autoSwitchOnRateLimit).toBe(true);
    expect(host.accountPools.plan(updated).eligible).toHaveLength(3);
    const previous = host.accountPools.plan(updated).selected!;
    const recovery = host.accountPools.plan(updated, {
      currentLease: {
        poolId: pool.id,
        memberId: previous.member.id,
        targetKey: previous.targetKey,
        revision: previous.revision,
        pinnedAt: 1,
      },
      failure: "rate_limited",
      excludeMemberIds: [previous.member.id],
    });
    expect(recovery.selected).toBeUndefined();
    expect(recovery.candidates[1]?.excluded).toBe("transfer_consent");
  });

  it("rejects paid consent for a key that only passed the model listing check", async () => {
    const { host, client, wsId } = await startPoolFixture();
    const key = await client.vault.create({
      label: "Model access only",
      kind: "api_key",
      provider: "openai",
      secrets: { apiKey: "fixture-key" },
    });
    host.repo.write(() => host.repo.saveVaultCredential({ ...key, verifyStatus: "ok", lastVerifiedAt: Date.now() }));
    expect(() =>
      host.accountPools.create({
        name: "Model access",
        executor: "codex",
        members: [{ target: { kind: "host_credential", credentialId: key.id } }],
        policy: {
          scope: { kind: "workspace", workspaceId: wsId },
          allowUnknownQuota: false,
          contextTransfer: [],
          paidFallbacks: [{ credentialId: key.id, revision: key.configRevision! }],
        },
      }),
    ).toThrow(expect.objectContaining({ code: "credential_changed" }));
  });

  it("does not spend on stale exhaustion after a subscription probe fails", async () => {
    const { host, profile, pool } = await startMeteredPool();
    const confirmed = host.repo.agentProfile(profile.id)!;
    confirmed.lastAccountSummary!.rateLimits!.ordinaryUsageAllowed = false;
    host.repo.write(() => host.repo.saveAgentProfile(confirmed));
    expect(host.accountPools.plan(pool).selected?.billing).toBe("metered");
    const probe = vi.spyOn(host.profiles, "probe").mockRejectedValueOnce(new Error("unavailable"));
    try {
      const checked = await host.accountPools.probeAll(pool.id, undefined, {
        memberId: pool.members[0]!.id,
        expectedRevision: pool.configRevision,
        force: true,
      });
      const plan = host.accountPools.plan(checked);
      expect(plan.selected).toBeUndefined();
      expect(plan.candidates[1]?.excluded).toBe("subscription_unconfirmed");
    } finally {
      probe.mockRestore();
    }
  });

  it.each(["removed", "replaced", "old record", "kept"] as const)(
    "preserves the previous delivery when reselecting the same pool and checks a %s assignment",
    async (change) => {
      const { host, profile, pool, key, adapter, client, send, paidCalls } = await startMeteredPool();
      const { repo } = host;
      const sub = repo.agentProfile(profile.id)!;
      sub.lastAccountSummary!.rateLimits!.ordinaryUsageAllowed = false;
      repo.write(() => repo.saveAgentProfile(sub));
      const first = await send();
      const agentId = first.result!.agentId!;
      finishTurn(await adapter.waitForSend(1), "Done");
      await waitUntil(() => repo.agent(agentId)?.state === "idle");
      const lease = repo.agent(agentId)!.poolLease!;
      const selected = { kind: "account_pool" as const, poolId: pool.id, expectedRevision: pool.configRevision! };
      const preview = await client.agentIdentity!(agentId, { override: selected });
      const configured = await client.command("agent.configure", {
        agentId,
        model: null,
        effort: null,
        permissionMode: "ask",
        authBindingOverride: selected,
        expectedConfig: preview.version,
      });
      expect(configured.status).toBe("accepted");
      expect(repo.agent(agentId)!.poolLease).toEqual(lease);
      const current = repo.accountPool(pool.id)!;
      if (change === "removed") current.members = current.members.filter((m) => m.id !== lease.memberId);
      if (change === "replaced") current.members[1]!.target = current.members[0]!.target;
      if (change === "old record") {
        repo.write(() => repo.saveAgent({ ...repo.agent(agentId)!, poolLease: null }));
        await client.vault.update(key.id, { expectedRevision: key.configRevision, region: "east" });
      }
      repo.write(() => repo.saveAccountPool(current));
      const before = { turns: repo.turns(agentId), items: repo.items(agentId), agent: repo.agent(agentId) };
      const result = await client.command("agent.send", { agentId, mode: "queue", text: "Continue", mentions: [] });
      if (change === "kept") {
        expect(result.status).toBe("accepted");
        await waitUntil(() => paidCalls().sends === 2);
        finishTurn(adapter.sessions.at(-1)!, "Done");
        await waitUntil(() => repo.agent(agentId)?.state === "idle");
      } else {
        expect(result).toMatchObject({ status: "rejected", error: { code: "account_changed" } });
        expect({ turns: repo.turns(agentId), items: repo.items(agentId), agent: repo.agent(agentId) }).toEqual(before);
        expect(paidCalls()).toEqual({ starts: 1, sends: 1 });
      }
    },
  );

  it.each(["revoked", "scope", "cap", "rotated", "reverified", "invalid", "renamed", "valid"] as const)(
    "checks a %s billing approval before accepting a follow-up on an existing metered lease",
    async (change) => {
      const { host, profile, pool, key, adapter, client, send, paidCalls } = await startMeteredPool();
      const { repo } = host;
      const sub = repo.agentProfile(profile.id)!;
      sub.lastAccountSummary!.rateLimits!.ordinaryUsageAllowed = false;
      repo.write(() => repo.saveAgentProfile(sub));
      const first = await send();
      expect(first.status).toBe("accepted");
      const agentId = first.result!.agentId!;
      finishTurn(await adapter.waitForSend(1), "First response");
      await waitUntil(() => repo.agent(agentId)?.state === "idle");
      expect(repo.agent(agentId)?.poolLease?.memberId).toBe(pool.members[1]!.id);
      expect(paidCalls()).toEqual({ starts: 1, sends: 1 });
      const history = repo.items(agentId);
      const turns = repo.turns(agentId);
      const current = repo.accountPool(pool.id)!;
      const policy = current.policy!;
      // A previously saved pool can have the same revision and fields this Host cannot enforce.
      if (change === "revoked") policy.paidFallbacks = [];
      if (change === "scope") policy.scope = { kind: "workspace", workspaceId: "another-workspace" };
      if (change === "cap") Object.assign(policy.paidFallbacks[0]!, { maxCostUsd: 1 });
      repo.write(() => repo.saveAccountPool(current));
      const lease = repo.agent(agentId)!.poolLease;
      const original = repo.vaultCredential(key.id)!;
      if (change === "rotated" || change === "reverified") {
        const updated = await client.vault.update(key.id, {
          expectedRevision: key.configRevision,
          headers: { "x-region": "east" },
        });
        expect(updated.configRevision).not.toBe(lease?.revision);
        if (change === "reverified") {
          repo.write(() =>
            repo.saveVaultCredential({
              ...original,
              ...updated,
              verifyStatus: "ok",
              organizationId: original.organizationId,
              lastVerifiedAt: Date.now(),
              billingEvidence: { ...original.billingEvidence!, revision: updated.configRevision! },
            }),
          );
        }
      }
      if (change === "invalid") {
        repo.write(() => repo.saveVaultCredential({ ...original, verifyStatus: "invalid" }));
      }
      if (change === "renamed") {
        const renamed = await client.vault.update(key.id, { label: "New label" });
        expect(renamed.configRevision).toBe(lease?.revision);
      }
      const receipt = await client.command("agent.send", { agentId, mode: "queue", text: "Continue", mentions: [] });
      if (change === "valid" || change === "renamed") {
        expect(receipt.status).toBe("accepted");
        await waitUntil(() => paidCalls().sends === 2);
        finishTurn(adapter.sessions.at(-1)!, "Second response");
        await waitUntil(() => repo.agent(agentId)?.state === "idle");
        return;
      }
      expect(receipt).toMatchObject({
        status: "rejected",
        error: { code: "account_changed" },
        result: { poolId: pool.id, reasons: change === "scope" ? "scope" : "paid_consent" },
      });
      expect(repo.items(agentId)).toEqual(history);
      expect(repo.turns(agentId)).toEqual(turns);
      expect(repo.agent(agentId)?.poolLease).toEqual(lease);
      expect(repo.agent(agentId)?.state).toBe("idle");
      expect(paidCalls()).toEqual({ starts: 1, sends: 1 });
    },
  );

  it.each(["throw", "unknown", "missing", "stale", "wrong subject"] as const)(
    "withholds paid fallback during and after a 600s cooldown after a %s recheck",
    async (failure) => {
      const { host, pool, profile, send, paidCalls } = await startMeteredPool();
      const memberId = pool.members[0]!.id;
      const account = host.repo.agentProfile(profile.id)!.lastAccountSummary!;
      const now = Date.now();
      const until = now + 600_000;
      const service = host.accountPools;
      service.recordFailure(pool.id, memberId, { code: "rate_limited", retryAfterSec: 600, now });
      const current = () => service.get(pool.id)!;
      expect(service.plan(current()).selected?.billing).toBe("metered");
      const probe = vi.spyOn(host.profiles, "probe");
      try {
        if (failure === "throw") probe.mockRejectedValueOnce(new Error("unavailable"));
        else
          probe.mockResolvedValueOnce({
            state: failure === "unknown" ? "unknown" : "authenticated",
            account: {
              ...account,
              rateLimits:
                failure === "missing"
                  ? null
                  : {
                      ...account.rateLimits!,
                      stale: failure === "stale",
                      accountId: failure === "wrong subject" ? "different" : account.id,
                      updatedAt: now,
                    },
            },
          });
        const checked = await service.probeAll(pool.id, undefined, {
          memberId,
          expectedRevision: pool.configRevision,
          force: true,
        });
        expect(checked.health?.[memberId]).toMatchObject({
          status: "cooling_down",
          cooldownUntil: until,
          lastErrorCode: "probe_unconfirmed",
          lastRateLimitedAt: now,
          consecutiveFailures: 1,
        });
        expect(() => service.clearCooldown(pool.id, memberId)).toThrow(
          expect.objectContaining({ code: "recheck_required" }),
        );
        for (const at of [now + 1, until, until + 1]) {
          const plan = service.plan(current(), { now: at });
          expect(plan.selected).toBeUndefined();
          expect(plan.candidates[1]?.excluded).toBe("subscription_unconfirmed");
        }
        expect((await send()).status).toBe("rejected");
        expect(paidCalls()).toEqual({ starts: 0, sends: 0 });
      } finally {
        probe.mockRestore();
      }
    },
  );

  it("keeps the deadline on an early positive check and narrows the denial on a fresh split reading", async () => {
    const { host, profile, pool, paidCalls } = await startMeteredPool();
    let now = Date.now();
    const service = new AccountPoolService({
      repo: host.repo,
      profiles: host.profiles,
      vault: host.vault,
      now: () => now,
    });
    const memberId = pool.members[0]!.id;
    const deadline = now + 600_000;
    service.recordFailure(pool.id, memberId, { code: "rate_limited", retryAfterSec: 600 });
    const probe = vi.spyOn(host.profiles, "probe");
    const check = async (ordinary: number, updatedAt = now) => {
      const current = host.repo.agentProfile(profile.id)!;
      const account = {
        ...current.lastAccountSummary!,
        rateLimits: {
          ordinaryUsageAllowed: null,
          spendControlReached: false,
          updatedAt,
          windows: [
            { id: "hour", label: "Hour", scope: "ordinary" as const, usedPercent: ordinary, resetsAt: null },
            { id: "spark", label: "Spark", modelFamily: "spark" as const, usedPercent: 12, resetsAt: null },
          ],
        },
      };
      host.repo.write(() => host.repo.saveAgentProfile({ ...current, lastAccountSummary: account }));
      probe.mockResolvedValueOnce({ state: "authenticated", account });
      return service.probeAll(pool.id, undefined, { memberId, expectedRevision: pool.configRevision });
    };
    try {
      now++;
      const early = await check(12);
      expect(early.health?.[memberId]).toMatchObject({
        status: "cooling_down",
        cooldownUntil: deadline,
        lastErrorCode: "recheck_pending",
      });
      expect(service.plan(early).candidates[1]?.excluded).toBe("subscription_unconfirmed");
      now = deadline;
      const cached = await check(12, deadline - 1);
      expect(cached.health?.[memberId]?.lastErrorCode).toBe("probe_unconfirmed");
      expect(service.plan(cached).selected).toBeUndefined();
      const fresh = await check(100);
      expect(service.plan(fresh, { model: "gpt-5" }).candidates[0]?.excluded).toBe("exhausted");
      expect(service.plan(fresh, { model: "gpt-5.3-codex-spark" }).selected?.billing).toBe("subscription");
      expect(paidCalls()).toEqual({ starts: 0, sends: 0 });
    } finally {
      probe.mockRestore();
    }
  });

  it("requires quota after expiry, then sends new work only on the recovered subscription", async () => {
    const { host, pool, profile, send, adapter, paidCalls, home } = await startMeteredPool();
    const memberId = pool.members[0]!.id;
    const account = host.repo.agentProfile(profile.id)!.lastAccountSummary!;
    const service = host.accountPools;
    service.recordFailure(pool.id, memberId, { code: "rate_limited", retryAfterSec: 600, now: Date.now() - 601_000 });
    const check = () =>
      service.probeAll(pool.id, undefined, { memberId, force: true, expectedRevision: pool.configRevision });
    const read = codexQuotaReader(home, 12, 100);
    let repaired = false;
    Object.assign(adapter, {
      auth: {
        probeProfile: async () => ({
          state: "authenticated",
          account: { ...account, rateLimits: repaired ? await read() : null },
        }),
      },
    });
    const failed = await check();
    expect(failed.health?.[memberId]?.lastErrorCode).toBe("probe_unconfirmed");
    expect(service.plan(failed).candidates[1]?.excluded).toBe("subscription_unconfirmed");
    expect((await send("standard")).status).toBe("rejected");
    expect(adapter.sessions).toHaveLength(0);
    repaired = true;
    const fresh = await check();
    expect(fresh.health?.[memberId]?.status).toBe("healthy");
    expect(adapter.sessions).toHaveLength(0);
    const receipt = await send("standard");
    expect(receipt.status, receipt.error?.message).toBe("accepted");
    const session = await adapter.waitForSend(1);
    expect(session.options.env?.CODEX_HOME).toBe(profile.directory);
    expect(paidCalls()).toEqual({ starts: 0, sends: 0 });
    finishTurn(session, "Done");
  });

  it.each([
    [100, 12, false],
    [12, 100, false],
    [12, 12, true],
  ] as const)(
    "routes parsed Codex windows after a member check (ordinary %i, Spark %i, denied %s)",
    async (ordinary, spark, denied) => {
      const { host, pool, profile, send, adapter, home, paidCalls } = await startMeteredPool();
      const memberId = pool.members[0]!.id;
      const read = codexQuotaReader(home, ordinary, spark, denied);
      const account = host.repo.agentProfile(profile.id)!.lastAccountSummary!;
      Object.assign(adapter, {
        auth: {
          probeProfile: async () => ({
            state: "authenticated",
            account: { ...account, rateLimits: await read() },
          }),
        },
      });
      const checked = await host.accountPools.probeAll(pool.id, undefined, {
        memberId,
        expectedRevision: pool.configRevision,
        force: true,
      });
      expect(host.repo.agentProfile(profile.id)?.lastAccountSummary?.rateLimits).toMatchObject({
        ordinaryUsageAllowed: denied ? false : null,
        windows: [
          { scope: "ordinary", usedPercent: ordinary },
          { modelFamily: "spark", usedPercent: spark },
        ],
      });
      expect(checked.health?.[memberId]?.status === "cooling_down").toBe(denied);
      for (const [model, used] of [
        ["gpt-5", ordinary],
        ["gpt-5.3-codex-spark", spark],
      ] as const) {
        const paid = denied || used === 100;
        expect(host.accountPools.plan(checked, { model }).selected?.billing).toBe(paid ? "metered" : "subscription");
        const count = adapter.sessions.length;
        const receipt = await send(model);
        expect(receipt.status, receipt.error?.message).toBe("accepted");
        const session = await adapter.waitForSend(count + 1);
        expect(Boolean(session.options.env?.OPENAI_API_KEY)).toBe(paid);
        if (!paid) expect(session.options.env?.CODEX_HOME).toBe(profile.directory);
        finishTurn(session, "Done");
        await waitUntil(() => host.repo.agent(receipt.result!.agentId!)?.state === "idle");
      }
      expect(paidCalls().sends).toBe(denied ? 2 : 1);
    },
  );

  it("persists a runtime model rejection, admits the other model and requires fresh matching quota after restart", async () => {
    const fixture = await startMeteredPool();
    const { host, profile, pool, send, home, adapter, paidCalls, wsId } = fixture;
    const memberId = pool.members[0]!.id;
    const updated = host.accountPools.update(pool.id, {
      expectedRevision: pool.configRevision!,
      autoSwitchOnRateLimit: false,
    });
    const first = await send("spark");
    const rejected = await adapter.waitForSend(1);
    rejected.emit({
      type: "error",
      code: "rate_limited",
      message: "Account rate limit",
      retryable: true,
      retryAfterSec: 600,
    });
    await waitUntil(() => host.repo.latestTurn(first.result!.agentId!)?.status === "failed");
    const next = await send("standard");
    expect(next.status, next.error?.message).toBe("accepted");
    const accepted = await adapter.waitForSend(2);
    expect(accepted.options.env?.CODEX_HOME).toBe(profile.directory);
    finishTurn(accepted, "Done");
    await waitUntil(() => host.repo.agent(next.result!.agentId!)?.state === "idle");
    expect(paidCalls()).toEqual({ starts: 0, sends: 0 });
    await fixture.closeServer();
    await fixture.closeHost();

    const reopened = await startPoolFixture({ home });
    const restored = reopened.host.accountPools.get(pool.id)!;
    const [denial] = poolModelCooldowns(restored, memberId);
    expect(denial).toMatchObject({ model: "spark", revision: profile.configRevision });
    let now = denial!.cooldownUntil + 1;
    const service = new AccountPoolService({
      repo: reopened.host.repo,
      profiles: reopened.host.profiles,
      vault: reopened.host.vault,
      now: () => now,
    });
    const select = (model: string) => service.selectMember(pool.id, { workspaceId: wsId, model });
    const check = () =>
      service.probeAll(pool.id, undefined, { memberId, force: true, expectedRevision: updated.configRevision });
    expect(select("standard")).toMatchObject({ kind: "selected", member: { id: memberId } });
    expect(select("spark")).toMatchObject({ kind: "exhausted" });
    const account = reopened.host.repo.agentProfile(profile.id)!.lastAccountSummary!;
    const probe = vi.spyOn(reopened.host.profiles, "probe");
    const reading = (model: string) => ({
      ...account,
      rateLimits: {
        ordinaryUsageAllowed: null,
        spendControlReached: false,
        updatedAt: now,
        windows: [{ id: model, label: model, modelIds: [model], usedPercent: 12, resetsAt: now + 60_000 }],
      },
    });
    try {
      probe.mockRejectedValueOnce(new Error("quota reader unavailable"));
      const failed = await check();
      expect(poolModelCooldowns(failed, memberId)).toEqual([denial]);
      expect(failed.health?.[memberId]).toMatchObject({
        status: "healthy",
        cooldownUntil: null,
        lastErrorCode: "probe_unconfirmed",
      });
      expect(select("standard")).toMatchObject({ kind: "selected", member: { id: memberId } });
      expect(select("spark")).toMatchObject({
        kind: "exhausted",
        reasons: expect.arrayContaining(["subscription_unconfirmed"]),
      });
      now++;
      const noWindow = reading("spark");
      noWindow.rateLimits.windows = [];
      probe.mockResolvedValueOnce({
        state: "authenticated",
        account: { ...noWindow, rateLimits: { ...noWindow.rateLimits, ordinaryUsageAllowed: true } },
      });
      expect(poolModelCooldowns(await check(), memberId)).toEqual([denial]);
      now++;
      probe.mockResolvedValueOnce({ state: "authenticated", account: reading("standard") });
      await check();
      expect(select("standard")).toMatchObject({ kind: "selected", member: { id: memberId } });
      expect(select("spark")).toMatchObject({ kind: "exhausted" });
      now++;
      probe.mockResolvedValueOnce({ state: "authenticated", account: reading("spark") });
      const verified = await check();
      expect(poolModelCooldowns(verified, memberId)).toHaveLength(0);
      expect(verified.health?.[memberId]?.lastErrorCode).toBeNull();
      expect(select("spark")).toMatchObject({ kind: "selected", member: { id: memberId } });
    } finally {
      probe.mockRestore();
    }
  });

  it.each(["throw", "missing", "stale"] as const)(
    "dispatches only the independently verified window after a %s model recheck",
    async (failure) => {
      const { host, pool, profile, adapter, send, paidCalls, client } = await startMeteredPool();
      const memberId = pool.members[0]!.id;
      const stored = host.repo.agentProfile(profile.id)!;
      const account = stored.lastAccountSummary!;
      const limits = account.rateLimits!;
      limits.windows[0]!.scope = "ordinary";
      limits.windows.push({ id: "spark", label: "Spark", modelFamily: "spark", usedPercent: 12, resetsAt: null });
      host.repo.write(() => host.repo.saveAgentProfile(stored));
      host.accountPools.recordFailure(pool.id, memberId, {
        code: "rate_limited",
        model: "spark",
        retryAfterSec: 60,
        now: Date.now() - 61_000,
      });
      let recovered = false;
      adapter.auth = {
        probeProfile: async () => {
          if (!recovered && failure === "throw") throw new Error("quota unavailable");
          return {
            state: "authenticated",
            account: {
              ...account,
              rateLimits:
                !recovered && failure === "missing" ? null : { ...limits, updatedAt: Date.now(), stale: !recovered },
            },
          };
        },
      };
      const check = () => client.pools.probe(pool.id, { memberId, expectedRevision: pool.configRevision });
      const failed = await check();
      expect(poolModelCooldowns(failed, memberId)).toHaveLength(1);
      expect(host.repo.agentProfile(profile.id)?.lastAccountSummary?.rateLimits).toEqual(limits);
      expect((await send("spark")).status).toBe("rejected");
      expect(adapter.sessions).toHaveLength(0);
      const ordinary = await send("standard");
      expect(ordinary.status, ordinary.error?.message).toBe("accepted");
      const first = await adapter.waitForSend(1);
      expect(first.options.env?.CODEX_HOME).toBe(profile.directory);
      finishTurn(first, "Done");
      await waitUntil(() => host.repo.agent(ordinary.result!.agentId!)?.state === "idle");
      expect(host.accountPools.get(pool.id)?.health?.[memberId]?.lastErrorCode).toBe("probe_unconfirmed");
      expect((await send("spark")).status).toBe("rejected");
      expect(adapter.sessions).toHaveLength(1);
      recovered = true;
      const fresh = await check();
      expect(poolModelCooldowns(fresh, memberId)).toHaveLength(0);
      expect(fresh.health?.[memberId]?.lastErrorCode).toBeNull();
      const spark = await send("spark");
      expect(spark.status, spark.error?.message).toBe("accepted");
      const second = await adapter.waitForSend(2);
      expect(second.options.env?.CODEX_HOME).toBe(profile.directory);
      finishTurn(second, "Done");
      expect(paidCalls()).toEqual({ starts: 0, sends: 0 });
    },
  );

  it("holds every model and paid fallback if a scoped check cannot identify the login", async () => {
    const { host, pool, adapter, send, paidCalls } = await startMeteredPool();
    const memberId = pool.members[0]!.id;
    host.accountPools.recordFailure(pool.id, memberId, {
      code: "rate_limited",
      model: "spark",
      retryAfterSec: 60,
      now: Date.now() - 61_000,
    });
    adapter.auth = { probeProfile: async () => ({ state: "unknown", account: null }) };
    const checked = await host.accountPools.probeAll(pool.id, undefined, {
      memberId,
      expectedRevision: pool.configRevision,
    });
    expect(checked.health?.[memberId]).toMatchObject({ status: "cooling_down", lastErrorCode: "probe_unconfirmed" });
    expect(host.accountPools.plan(checked, { model: "standard" }).candidates[1]?.excluded).toBe(
      "subscription_unconfirmed",
    );
    expect((await send("standard")).status).toBe("rejected");
    expect(adapter.sessions).toHaveLength(0);
    expect(paidCalls()).toEqual({ starts: 0, sends: 0 });
  });

  it("keeps a metered key on hold when only the model list is readable", async () => {
    const { host, pool } = await startMeteredPool();
    const memberId = pool.members[1]!.id;
    const now = Date.now();
    host.accountPools.recordFailure(pool.id, memberId, { code: "rate_limited", retryAfterSec: 60, now: now - 61_000 });
    const verify = vi.spyOn(host.vault, "verify").mockResolvedValueOnce({
      ok: true,
      status: "ok",
      message: "HTTP 200",
      models: ["example"],
      checkedAt: now,
    });
    try {
      const checked = await host.accountPools.probeAll(pool.id, undefined, {
        memberId,
        expectedRevision: pool.configRevision,
        force: true,
      });
      expect(checked.health?.[memberId]).toMatchObject({ status: "cooling_down", lastErrorCode: "probe_unconfirmed" });
      expect(host.accountPools.plan(checked).candidates[1]?.excluded).toBe("cooling_down");
    } finally {
      verify.mockRestore();
    }
  });

  it("checks only the expired member, shares a pending check and waits for fresh access evidence", async () => {
    const { host, pool, profiles } = await startResumablePool();
    let now = Date.now();
    const service = new AccountPoolService({
      repo: host.repo,
      profiles: host.profiles,
      vault: host.vault,
      now: () => now,
    });
    const memberId = pool.members[0]!.id;
    const profile = host.repo.agentProfile(profiles[0]!.id)!;
    const account = profile.lastAccountSummary!;
    const limits = account.rateLimits!;
    const week = now + 70_000;
    limits.windows = [
      { id: "hour", label: "Hour", usedPercent: 50, resetsAt: now + 10_000 },
      { id: "week", label: "Week", usedPercent: 100, resetsAt: week },
      { id: "other", label: "Other", usedPercent: 100, modelIds: ["other"], resetsAt: week + 100_000 },
    ];
    host.repo.write(() => host.repo.saveAgentProfile(profile));
    const health = () => service.get(pool.id)?.health?.[memberId];
    service.recordFailure(pool.id, memberId, { code: "rate_limited", model: "current", retryAfterSec: 5 });
    expect(health()?.cooldownUntil).toBe(week);
    now = week + 1;
    expect(() => service.clearCooldown(pool.id, memberId)).toThrow(
      expect.objectContaining({ code: "recheck_required" }),
    );
    const probe = vi.spyOn(host.profiles, "probe").mockRejectedValueOnce(new Error("unavailable"));
    const check = () =>
      service.probeAll(pool.id, undefined, { memberId, expectedRevision: pool.configRevision, force: true });
    await Promise.all([check(), check()]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(health()?.status).toBe("cooling_down");
    expect(
      service.selectMember(pool.id, { workspaceId: host.repo.workspaces()[0]!.id, model: "current" }),
    ).not.toMatchObject({
      member: { id: memberId },
    });
    const fresh = {
      ...account,
      rateLimits: {
        ...limits,
        ordinaryUsageAllowed: null,
        updatedAt: now,
        windows: [
          {
            id: "primary",
            label: "5-hour window",
            scope: "ordinary" as const,
            usedPercent: 12,
            resetsAt: now + 10_000,
          },
          {
            id: "secondary",
            label: "7-day window",
            scope: "ordinary" as const,
            usedPercent: 40,
            resetsAt: now + 70_000,
          },
          {
            id: "spark:primary",
            label: "Spark",
            modelFamily: "spark" as const,
            usedPercent: 100,
            resetsAt: now + 80_000,
          },
        ],
      },
    };
    host.repo.write(() => host.repo.saveAgentProfile({ ...profile, lastAccountSummary: fresh }));
    probe.mockResolvedValueOnce({ state: "authenticated", account: fresh });
    await check();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(health()?.status).toBe("healthy");
    expect(
      service.selectMember(pool.id, { workspaceId: host.repo.workspaces()[0]!.id, model: "current" }),
    ).toMatchObject({
      kind: "selected",
      member: { id: memberId },
    });
    expect(
      service.selectMember(pool.id, { workspaceId: host.repo.workspaces()[0]!.id, model: "spark" }),
    ).not.toMatchObject({
      member: { id: memberId },
    });
    await expect(service.probeAll(pool.id, undefined, { memberId })).rejects.toMatchObject({ code: "pool_changed" });
    await expect(service.probeAll(pool.id, undefined, { memberId, expectedRevision: "old" })).rejects.toMatchObject({
      code: "pool_changed",
    });
    probe.mockRestore();
  });

  it("refreshes discovery only when a reviewed change affects the executor default", async () => {
    const h = await startPoolFixture();
    const { client, host, adapter, wsId } = h;
    const executor = "codex";
    const profile = await client.profiles.create({ executor, mode: "managed", name: "Direct", cloneBaseConfig: false });
    const pool = await client.pools.create({
      executor,
      name: "Explicit",
      policy: h.authorizeTeam([profile]),
      members: [{ target: { kind: "isolated_profile", profileId: profile.id } }],
    });
    const review = client.bindings.review!;
    const refresh = vi.spyOn(host.executors, "refreshOne");
    const update = async (strategy: "round_robin" | "priority") => {
      const edit = {
        action: "updatePool" as const,
        id: pool.id,
        input: { expectedRevision: host.accountPools.get(pool.id)!.configRevision, strategy },
      };
      const command = { ...edit, version: (await review(edit)).version! };
      const id = newAccountCommandId();
      const result = await review(command, undefined, id);
      expect(result.status).toBe("applied");
      expect(await review(command, undefined, id)).toEqual(result);
    };
    await update("round_robin");
    expect(refresh).not.toHaveBeenCalledWith(executor, { invalidate: true });
    expect(host.executors.info(executor)?.readiness.status).toBe("ready");
    const created = await client.command("agent.create", {
      executor,
      workspaceId: wsId,
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      authBindingOverride: { kind: "account_pool", poolId: pool.id },
      text: "send immediately",
      mentions: [],
    });
    expect(created.result?.agentId).toBeTruthy();
    finishTurn(await adapter.waitForSend(1, 1), "done");
    await waitUntil(() => host.repo.agent(created.result!.agentId!)?.state === "idle");
    await h.bindDefaultPool(pool.id);
    refresh.mockClear();
    await update("priority");
    expect(refresh.mock.calls.filter(([id, options]) => id === executor && options?.invalidate)).toHaveLength(1);
  });

  it("reviews binding precedence, affected pool users and stale edits through the operator SDK", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const { wsId: workspaceId, client } = h;
    const projectId = h.host.repo.workspace(workspaceId)!.projectId;
    const executor = "codex";
    const review = client.bindings.review!;
    const resolve = () => review({ action: "resolve", executor, workspaceId });
    expect((await resolve()).binding).toBeNull();
    await expect(
      review({
        action: "bind",
        input: {
          executor,
          scope: { kind: "workspace", workspaceId },
          target: { kind: "isolated_profile", profileId: "missing" },
        },
      }),
    ).rejects.toMatchObject({ status: 404 });
    const defaults = await client.bindings.upsert({
      executor,
      scope: { kind: "executor_default" },
      target: { kind: "native_default" },
    });
    const profile = await client.profiles.create({
      executor,
      mode: "managed",
      name: "Reviewed",
      cloneBaseConfig: false,
    });
    h.authorizeTeam([profile]);
    const member = { target: { kind: "isolated_profile" as const, profileId: profile.id } };
    const testPool = await client.pools.create({
      executor,
      name: "Group",
      members: [member],
    });
    const input = {
      executor,
      scope: { kind: "project" as const, projectId },
      target: { kind: "account_pool" as const, poolId: testPool.id },
      envOverrides: { EXAMPLE: "not-for-output" },
    };
    const refresh = vi.spyOn(h.host.executors, "refreshOne");
    const pending = await review({ action: "bind", input });
    expect(pending.affectedWorkspaces).toContain(workspaceId);
    expect((await resolve()).binding?.id).toBe(defaults.id);
    const applied = await review({ action: "bind", input, version: pending.version! });
    expect(applied.status).toBe("applied");
    expect(JSON.stringify(applied)).not.toContain("not-for-output");
    expect((await resolve()).inherited?.id).toBe(defaults.id);
    const created = await client.command("agent.create", {
      executor,
      workspaceId,
      model: null,
      effort: null,
      parentId: null,
      text: "test",
      mentions: [],
      permissionMode: "auto",
    });
    const id = created.result!.agentId!;
    const session = await h.adapter.waitForSend(1, 1);
    const busy = await review({ action: "removePool", id: testPool.id });
    await expect(review({ action: "removePool", id: testPool.id, version: busy.version! })).rejects.toMatchObject({
      status: 409,
    });
    expect((await resolve()).binding?.id).toBe(applied.binding?.id);
    finishTurn(session, "done");
    await waitUntil(() => h.host.repo.agent(id)?.state === "idle");
    const old = await review({ action: "removePool", id: testPool.id });
    expect(old.affectedBindings).toContain(applied.binding?.id);
    expect(old.affectedSessions).toContain(id);
    expect(old.leasedSessions).toContain(id);
    expect(old.fallbackBindings?.find((r) => r.workspaceId === workspaceId)?.binding?.id).toBe(defaults.id);
    const unbind = { action: "unbind" as const, id: applied.binding!.id };
    const beforeOverride = await review(unbind);
    expect(beforeOverride.leasedSessions).toContain(id);
    const original = h.host.repo.agent(id)!;
    h.host.repo.write(() =>
      h.host.repo.saveAgent({ ...original, authBindingOverride: { kind: "native_account", accountId: "selected" } }),
    );
    const overridden = await review(unbind);
    expect(overridden.affectedSessions).not.toContain(id);
    expect(overridden.launchSettingsSessions).toEqual([]);
    expect(overridden.leasedSessions).not.toContain(id);
    await expect(review({ ...unbind, version: beforeOverride.version! })).rejects.toMatchObject({ status: 409 });
    const independent = await review({ action: "updatePool", id: testPool.id, input: { strategy: "round_robin" } });
    expect(independent.affectedSessions).not.toContain(id);
    expect(independent.leasedSessions).toContain(id);
    expect(independent.launchSettingsSessions).toEqual([]);
    h.host.repo.write(() => h.host.repo.saveAgent(original));
    const changed = await client.bindings.upsert({
      executor,
      scope: { kind: "workspace", workspaceId },
      target: { kind: "native_default" },
    });
    await expect(review({ action: "removePool", id: testPool.id, version: old.version! })).rejects.toMatchObject({
      status: 409,
    });
    expect(h.host.accountPools.get(testPool.id)).not.toBeNull();
    const plan = await review({ action: "unbind", id: changed.id });
    expect(plan.fallbackBindings?.[0]?.binding?.id).toBe(applied.binding?.id);
    await review({ action: "unbind", id: changed.id, version: plan.version! });
    const patch = { action: "updatePool" as const, id: testPool.id, input: { strategy: "round_robin" as const } };
    const edit = await review(patch);
    await expect(review({ ...patch, input: { strategy: "priority" }, version: edit.version! })).rejects.toMatchObject({
      status: 409,
    });
    const poolCommand = "c-0123456789abcdef0123456789abcdef";
    const versionedPatch = { ...patch, version: edit.version! };
    const poolImpact = await review(versionedPatch, undefined, poolCommand);
    expect(poolImpact.status).toBe("applied");
    await expect(client.bindings.recoverReview!(poolCommand, versionedPatch)).resolves.toEqual(poolImpact);
    expect(h.host.accountPools.get(testPool.id)?.strategy).toBe("round_robin");
    const current = h.host.accountPools.get(testPool.id)!;
    const same = { ...patch, input: { ...patch.input, members: [member] } };
    const repeated = await review(same);
    expect(repeated.status).toBe("unchanged");
    expect(repeated.members?.[0]?.id).toBe(current.members[0]?.id);
    expect((await review({ ...same, version: repeated.version! })).status).toBe("unchanged");
    expect(await client.pools.update(testPool.id, same.input)).toEqual(current);
    expect(h.host.accountPools.get(testPool.id)).toEqual(current);
    const remove = await review({ action: "removePool", id: testPool.id });
    await review({ action: "removePool", id: testPool.id, version: remove.version! });
    expect(h.host.accountPools.get(testPool.id)).toBeNull();
    expect(h.host.repo.agent(id)?.poolLease).toBeNull();
    expect(h.host.repo.agent(id)?.accountHistory?.lease?.poolId).toBe(testPool.id);
    expect((await resolve()).binding?.id).toBe(defaults.id);
    expect(refresh).not.toHaveBeenCalledWith(executor, { invalidate: true });
  });

  it.each([false, true])("keeps and redacts the scheduled run across a switch (failure=%s)", async (failure) => {
    const { host, scheduled, run, adapter, agentId, runId, origin } = await startScheduledPool();
    const initialTurnId = run().turnId;
    const message = "Account limit for member@example.invalid token=synthetic-token confidential.txt";
    scheduled.emit({ type: "text.delta", key: "part", delta: "Partial report" });
    scheduled.emit({ type: "error", code: "rate_limited", message, retryable: true });
    await waitUntil(() => adapter.sessions.flatMap((session) => session.sent).length > 2);
    expect(run().status).toBe("running");
    expect(run().turnId).not.toBe(initialTurnId);
    expect(run().turnId).toBe(host.repo.latestTurn(agentId)?.id);
    const notifications = () => host.notifications.list().notifications.filter((entry) => entry.agentId === agentId);
    expect(notifications().some((entry) => entry.kind.endsWith(".failed"))).toBe(false);
    const replacement = adapter.sessions.at(-1)!;
    if (failure) {
      replacement.emit({
        type: "error",
        code: "billing_required",
        message,
        detail: message,
        nativeCode: message,
        retryable: false,
      });
    } else finishTurn(replacement, "Complete");
    await waitUntil(() => run().status === (failure ? "failed" : "completed"));
    const failed = notifications().filter((entry) => entry.kind.endsWith(".failed"));
    expect(failed).toHaveLength(failure ? 1 : 0);
    if (failure) expect(failed.find((entry) => entry.kind === "plan.failed")?.runId).toBe(runId);
    for (const entry of notifications()) {
      expect(entry).toMatchObject(buildRedactedNotificationCopy(entry.kind));
      expect(entry.deepLink).toContain(agentId);
    }
    const privateData = /Private report|example.invalid|synthetic-token|confidential.txt/;
    expect(JSON.stringify(host.snapshot().notifications)).not.toMatch(privateData);
    if (failure) {
      expect(run().reason).not.toMatch(privateData);
      expect(host.repo.latestTurn(agentId)?.message).not.toMatch(privateData);
      const error = host.repo.items(agentId).findLast((item) => item.kind === "error");
      expect(error).toMatchObject({ code: "billing_required", recoveryAction: "billing" });
      expect(JSON.stringify(error)).not.toMatch(privateData);
      const doctor = await fetch(`${origin}${SystemDoctorRoutes.doctor}`, {
        headers: { authorization: `Ramulus-Host ${host.token}` },
      });
      expect(doctor.status).toBe(200);
      const report = await doctor.json();
      expect(report.checks.length).toBeGreaterThan(0);
      expect(JSON.stringify(report)).not.toMatch(privateData);
    }
  });

  it.each([false, true])("rechecks the schedule while opening a backup (partial output=%s)", async (partial) => {
    const { client, scheduled, adapter, run, scheduleId } = await startScheduledPool();
    const start = adapter.start;
    let opening!: () => void;
    const opened = new Promise<void>((resolve) => {
      opening = resolve;
    });
    let release!: () => void;
    const canOpen = new Promise<void>((resolve) => {
      release = resolve;
    });
    adapter.start = async (options) => {
      opening();
      await canOpen;
      return start(options);
    };
    if (partial) scheduled.emit({ type: "text.delta", key: "part", delta: "Partial report" });
    scheduled.emit({ type: "error", code: "rate_limited", message: "Account limit", retryable: true });
    try {
      await opened;
      expect(run().status).toBe("starting");
      await client.command("schedule.setExecution", { scheduleId, revision: 1, allowed: false });
    } finally {
      release();
    }
    await waitUntil(() => run().status === "failed" || adapter.sessions.flatMap((session) => session.sent).length > 2);
    expect(run().status).toBe("failed");
    expect(adapter.sessions.at(-1)?.sent).toHaveLength(0);
  });

  it("waits for the replacement account before advancing queued input", async () => {
    const { first, client, agentId, host, adapter } = await startResumablePool();
    const queued = await client.command("agent.send", { agentId, text: "Next part", mentions: [], mode: "queue" });
    const followUp = () => host.repo.item(queued.result!.followUpId!);
    first.emit({ type: "text.delta", key: "part", delta: "First section" });
    first.emit({ type: "error", code: "rate_limited", message: "Account limit", retryable: true });
    const second = await adapter.waitForSend(2);
    expect(followUp()).toMatchObject({ afterTurnId: host.repo.latestTurn(agentId)?.id });
    expect(second.sent).toHaveLength(1);
    finishTurn(second, "Done");
    await waitUntil(() => adapter.sessions.flatMap((session) => session.sent).length === 3);
    const next = adapter.sessions.at(-1)!;
    expect(next.sent.at(-1)?.text).toContain("Next part");
    expect(host.repo.latestTurn(agentId)?.poolRecovery?.triedMemberIds).toEqual([]);
    finishTurn(next, "Finished");
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
  });

  it.each([false, true])("ties scheduled pool recovery to the original grant (replace grant=%s)", async (replace) => {
    const { host, scheduled, client, scheduleId, agentId, adapter } = await startScheduledPool();
    scheduled.emit({ type: "session.ref", ref: scheduled.nativeRef()! });
    adapter.readNativeHistory = async () => [
      {
        userText: "Summarize confidential.txt",
        assistantText: "",
        nativeTerminal: "interrupted",
        status: "interrupted",
        timestamp: null,
      },
    ];
    scheduled.crash();
    await waitUntil(() => host.repo.agent(agentId)?.autoResumeState?.status === "scheduled");
    const revoke = () => client.command("schedule.setExecution", { scheduleId, revision: 1, allowed: false });
    if (replace) {
      await revoke();
      await client.command("schedule.setExecution", { scheduleId, revision: 2, allowed: true });
    }
    await client.command("autoResume.triggerNow", { agentId });
    const count = () => adapter.sessions.flatMap((session) => session.sent).length;
    await waitUntil(() => count() > 2 || host.repo.agent(agentId)?.autoResumeState?.status === "skipped");
    if (replace) {
      expect(count()).toBe(2);
      expect(host.repo.agent(agentId)?.autoResumeState?.reason).toBe("schedule_disabled");
      return;
    }
    expect(count()).toBe(3);
    await revoke();
    adapter.sessions.at(-1)!.emit({ type: "error", code: "rate_limited", message: "Account limit", retryable: true });
    await waitUntil(() => count() > 3 || host.repo.agent(agentId)?.state === "failed");
    expect(count()).toBe(3);
    expect(host.repo.agent(agentId)?.poolLease?.switchCount).toBe(0);
  });

  it.each([false, true])("does not switch accounts after schedule revocation (partial output=%s)", async (partial) => {
    const { scheduled, client, scheduleId, run, adapter, host, agentId } = await startScheduledPool();
    if (partial) scheduled.emit({ type: "text.delta", key: "part", delta: "Partial report" });
    await client.command("schedule.setExecution", { scheduleId, revision: 1, allowed: false });
    scheduled.emit({ type: "error", code: "rate_limited", message: "Account limit", retryable: true });
    await waitUntil(() => run().status === "failed" || adapter.sessions.flatMap((session) => session.sent).length > 2);
    expect(host.repo.agent(agentId)?.poolLease?.switchCount).toBe(0);
    expect(adapter.sessions.flatMap((session) => session.sent)).toHaveLength(2);
    expect(run().status).toBe("failed");
  });

  it.each([false, true])("keeps the switch limit after disconnect (partial output=%s)", async (partial) => {
    const { first, adapter, client, host, agentId, profiles } = await startResumablePool();
    if (partial) first.emit({ type: "text.delta", key: "partial", delta: "First section" });
    first.emit({ type: "error", code: "rate_limited", message: "Account limit", retryable: true });
    const second = await adapter.waitForSend(2);
    expect(second.options.env?.CODEX_HOME).toBe(profiles[1]?.directory);
    second.emit({ type: "session.ref", ref: second.nativeRef()! });
    const userText = host.repo
      .itemsForTurns(agentId, [host.repo.latestTurn(agentId)!.id], false)
      .find((item) => item.kind === "user_message")!.text;
    adapter.readNativeHistory = async () => [
      { userText, assistantText: "", nativeTerminal: "interrupted", status: "interrupted", timestamp: null },
    ];
    second.crash();
    await waitUntil(() => host.repo.agent(agentId)?.autoResumeState?.status === "scheduled");
    await client.command("autoResume.triggerNow", { agentId });
    const resumed = await adapter.waitForSend(3);
    expect(resumed.options.env?.CODEX_HOME).toBe(profiles[1]?.directory);
    expect(host.repo.latestTurn(agentId)?.poolRecovery?.triedMemberIds).toHaveLength(1);
    resumed.emit({ type: "error", code: "billing_required", message: "Insufficient credits", retryable: false });
    await waitUntil(() => host.repo.agent(agentId)?.state === "failed" || adapter.sessions.length > 3);
    expect(adapter.sessions).toHaveLength(3);
    expect(host.repo.agent(agentId)?.poolLease?.switchCount).toBe(1);
    expect(host.repo.latestTurn(agentId)?.accountAttempts?.at(-1)?.reason).toBe("billing_required");
  });

  it("excludes earlier attempts after a restart even if their cooldown was cleared", async () => {
    const fixture = await startResumablePool(2);
    const { first, adapter, client, agentId, pool, profiles, home } = fixture;
    first.emit({ type: "text.delta", key: "partial", delta: "Partial result" });
    first.emit({ type: "error", code: "rate_limited", message: "Account limit", retryable: true });
    const second = await adapter.waitForSend(2);
    second.emit({ type: "session.ref", ref: second.nativeRef()! });
    const memberId = pool.members[0]!.id;
    const cleared = await client.pools.clearCooldown(pool.id, memberId);
    const firstAccount = fixture.host.repo.agentProfile(profiles[0]!.id)!.lastAccountSummary!;
    adapter.auth = {
      probeProfile: async () => ({
        state: "authenticated",
        account: { ...firstAccount, rateLimits: { ...firstAccount.rateLimits!, updatedAt: Date.now() } },
      }),
    };
    await waitUntil(() => Date.now() > cleared.health![memberId]!.lastRateLimitedAt!);
    const checked = await client.pools.probe(pool.id, { memberId, expectedRevision: pool.configRevision });
    expect(checked.health?.[memberId]?.status).toBe("healthy");
    second.cancel = async () => second.emit({ type: "turn.done", status: "interrupted", message: "Restart" });
    await fixture.closeServer();
    await fixture.closeHost();
    const reopened = await startPoolFixture({ home, resumeDelay: 25 });
    await waitUntil(() => reopened.adapter.sessions.length > 0, 5000, "resume after Host restart");
    const resumed = await reopened.adapter.waitForSend(1);
    expect(resumed.options.env?.CODEX_HOME).toBe(profiles[1]?.directory);
    // A fresh turn would choose the recovered first member. This one has already tried it.
    expect(reopened.host.accountPools.selectMember(pool.id, { workspaceId: fixture.wsId })).toMatchObject({
      kind: "selected",
      member: { id: memberId },
    });
    resumed.emit({ type: "error", code: "rate_limited", message: "Account limit", retryable: true });
    const last = await reopened.adapter.waitForSend(2);
    expect(last.options.env?.CODEX_HOME).toBe(profiles[2]?.directory);
    finishTurn(last, "Finished");
    await waitUntil(() => reopened.host.repo.agent(agentId)?.state === "idle");
    expect(reopened.host.repo.latestTurn(agentId)?.poolRecovery?.triedMemberIds).toEqual([
      pool.members[0]?.id,
      pool.members[1]?.id,
    ]);
    await reopened.client.command("agent.send", { agentId, text: "New request", mentions: [], mode: "queue" });
    await reopened.adapter.waitForSend(2, 2);
    expect(reopened.host.repo.latestTurn(agentId)?.poolRecovery?.triedMemberIds).toEqual([]);
    finishTurn(last, "Done");
  });

  it.each(["policy", "health"])("stops recovery after a change in pool %s", async (change) => {
    const { first, adapter, host, client, agentId, pool } = await startResumablePool();
    adapter.readNativeHistory = async () => [
      {
        userText: "Continue the report",
        assistantText: "",
        nativeTerminal: "interrupted",
        status: "interrupted",
        timestamp: null,
      },
    ];
    first.emit({ type: "session.ref", ref: first.nativeRef()! });
    first.crash();
    await waitUntil(() => host.repo.agent(agentId)?.autoResumeState?.status === "scheduled");
    if (change === "policy") {
      await client.pools.update(pool.id, { expectedRevision: pool.configRevision, maxSwitchesPerTurn: 2 });
    } else {
      host.accountPools.recordFailure(pool.id, pool.members[0]!.id, { code: "rate_limited" });
    }
    await client.command("autoResume.triggerNow", { agentId });
    await waitUntil(
      () =>
        host.repo.latestTurn(agentId)?.status === "failed" ||
        host.repo.agent(agentId)?.autoResumeState?.status === "skipped" ||
        adapter.sessions.length > 1,
    );
    expect(adapter.sessions).toHaveLength(1);
    expect(host.repo.agent(agentId)?.poolLease?.memberId).toBe(pool.members[0]?.id);
    expect(
      host.repo.latestTurn(agentId)?.accountAttempts?.some((attempt) => attempt.outcome === "attempted"),
    ).toBeFalsy();
  });

  it("checks pending tool effects before resuming a pool after disconnect", async () => {
    const { first, adapter, host, agentId, client } = await startResumablePool();
    first.emit({ type: "session.ref", ref: first.nativeRef()! });
    first.emit({
      type: "tool.started",
      callId: "pending",
      toolKind: "execute",
      title: "",
      input: null,
      locations: [],
    });
    first.crash();
    await waitUntil(() => host.repo.agent(agentId)?.autoResumeState?.status === "scheduled");
    await client.command("autoResume.triggerNow", { agentId });
    await waitUntil(
      () => host.repo.agent(agentId)?.autoResumeState?.status === "skipped" || adapter.sessions.length > 1,
    );
    expect(adapter.sessions).toHaveLength(1);
    expect(host.repo.agent(agentId)?.autoResumeState?.reason).toBe("unconfirmed_side_effects");
    expect(host.repo.agent(agentId)?.state).toBe("unknown");
    expect(
      host.notifications.list().notifications.find((entry) => entry.groupKey === `auto-resume:${agentId}:skipped`),
    ).toMatchObject(buildRedactedNotificationCopy("agent.approval"));
  });

  it.each(["quota", "disconnect"])("respects a stop when the adapter reports %s during cancellation", async (event) => {
    const { first, client, host, agentId, adapter } = await startResumablePool();
    first.cancel = async () => {
      if (event === "disconnect") first.crash();
      else first.emit({ type: "error", code: "rate_limited", message: "Account limit", retryable: true });
    };
    await client.command("agent.stop", { agentId });
    await waitUntil(() => host.repo.latestTurn(agentId)?.status !== "running");
    expect(host.repo.latestTurn(agentId)?.interruptionKind).toBe("user_stop");
    expect(host.repo.agent(agentId)?.autoResumeState?.status).not.toBe("scheduled");
    expect(host.repo.agent(agentId)?.poolLease?.switchCount).toBe(0);
    expect(adapter.sessions).toHaveLength(1);
  });

  it("keeps internal retry identities out of live, paginated and incremental history", async () => {
    const { first, client, host, agentId, adapter } = await startResumablePool();
    const since = host.repo.lastSeq();
    first.emit({ type: "error", code: "rate_limited", message: "Account limit", retryable: true });
    const second = await adapter.waitForSend(2);
    const turn = host.repo.latestTurn(agentId)!;
    expect(turn.poolRecovery).toHaveProperty("triedIdentities");
    expect(turn.poolRecovery?.triedMemberIds).toHaveLength(1);
    const publicTurns = await Promise.all([
      client.conversation(agentId),
      client.conversation(agentId, { limit: 1 }),
      client.conversation(agentId, { sinceSeq: since }),
    ]);
    for (const response of publicTurns) {
      expect(response.turns.at(-1)?.poolRecovery?.triedMemberIds).toEqual(turn.poolRecovery?.triedMemberIds);
      expect(JSON.stringify(response.turns)).not.toContain("triedIdentities");
    }
    expect(JSON.stringify(host.repo.eventsSinceRaw(since))).not.toContain("triedIdentities");
    expect(JSON.stringify(host.repo.replayBatch(since, host.repo.lastSeq(), 1000, 1_000_000))).not.toContain(
      "triedIdentities",
    );
    finishTurn(second, "Finished");
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
  });

  it("preserves retry progress and usage without persisting native account messages", async () => {
    const { first, host, agentId } = await startResumablePool();
    const marker = "private-diagnostic@example.invalid";
    const seq = host.repo.lastSeq();
    first.emit({
      type: "status.notice",
      level: "warning",
      title: marker,
      code: "rate_limited",
      rateLimitStatus: "allowed_warning",
      message: marker,
      usedPercent: 85,
    });
    first.emit({
      type: "status.notice",
      level: "retry",
      code: "rate_limited",
      message: marker,
      attempt: 1,
      maxAttempts: 3,
      retryDelayMs: 500,
    });
    await waitUntil(() => !!host.repo.latestTurn(agentId)?.retryNotice);
    const notice = host.repo.latestTurn(agentId)?.retryNotice;
    expect(notice).toMatchObject({ code: "rate_limited", attempt: 1, maxAttempts: 3, retryDelayMs: 500 });
    expect(host.repo.items(agentId).some((i) => i.kind === "note" && i.text.includes("85%"))).toBe(true);
    expect(JSON.stringify(host.repo.eventsSinceRaw(seq))).not.toContain(marker);
    finishTurn(first, "Done");
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      first.emit({ type: "error", code: "rate_limited", message: marker, retryable: true });
      await waitUntil(() => log.mock.calls.some((args) => String(args[0]).includes(agentId)));
      expect(JSON.stringify(log.mock.calls)).not.toContain(marker);
      expect(host.repo.latestTurn(agentId)?.status).toBe("completed");
    } finally {
      log.mockRestore();
    }
  });

  it.each(["quota", "disconnect", "withdraw-first", "withdraw-last"])(
    "preserves the human decision when a blocking question meets %s",
    async (event) => {
      const { first, adapter, host, agentId, pool } = await startResumablePool();
      first.emit({
        type: "question.requested",
        requestId: "pending-question",
        questions: [
          {
            id: "target",
            header: null,
            prompt: "Which environment?",
            multiSelect: false,
            allowOther: true,
            required: true,
            options: [{ label: "Staging", description: null }],
          },
        ],
      });
      await waitUntil(() => host.repo.agent(agentId)?.state === "waiting");
      const prompt = () =>
        host.repo.items(agentId).find((item) => item.kind === "question" && item.requestId === "pending-question");
      const withdraw = () => first.emit({ type: "request.cancelled", requestId: "pending-question" });
      const answer = () =>
        host.runtime.answer(agentId, "pending-question", { kind: "question", answers: { target: ["Staging"] } });
      if (event === "disconnect") first.crash();
      else {
        if (event === "withdraw-first") withdraw();
        const count = host.repo.items(agentId).length;
        first.emit({
          type: "error",
          code: "rate_limited",
          message: "Account limit",
          retryable: true,
          retryAfterSec: 600,
        });
        if (event !== "withdraw-first") {
          await waitUntil(() => host.repo.items(agentId).length > count);
          expect(host.repo.agent(agentId)).toMatchObject({ state: "waiting", attention: "question" });
          expect(prompt()).toMatchObject({ status: "pending", answers: null });
          expect(first.answers).toEqual([]);
          const next = () =>
            host.accountPools.selectMember(pool.id, { workspaceId: host.repo.agent(agentId)!.workspaceId });
          expect(next()).toMatchObject({ kind: "selected", member: { id: pool.members[1]!.id } });
          if (event === "withdraw-last") withdraw();
          else {
            await answer();
            expect(prompt()).toMatchObject({ status: "answered" });
            expect(next()).toMatchObject({ kind: "selected", member: { id: pool.members[1]!.id } });
          }
        }
      }
      await waitUntil(() => host.repo.latestTurn(agentId)?.status !== "running");
      if (event.startsWith("withdraw")) expect(prompt()).toMatchObject({ status: "cancelled" });
      if (event === "disconnect") expect(prompt()).toMatchObject({ status: "expired" });
      await expect(answer()).rejects.toMatchObject({ code: "request_closed" });
      expect(first.answers).toHaveLength(event === "quota" ? 1 : 0);
      expect(first.sent).toHaveLength(1);
      expect(host.repo.latestTurn(agentId)?.interruptedWaitingForHuman).toBe(true);
      expect(host.repo.agent(agentId)?.autoResumeState?.status).not.toBe("scheduled");
      expect(host.repo.agent(agentId)?.poolLease?.switchCount).toBe(0);
      expect(adapter.sessions).toHaveLength(1);
    },
  );

  it("checks single-use transfers against the actual history, organization and destination revision", async () => {
    const fixture = await startPoolFixture({ executor: "codex" });
    const create = (name: string) =>
      fixture.client.profiles.create({ name, executor: "codex", mode: "managed", cloneBaseConfig: false });
    const first = await create("C");
    const second = await create("D");
    const outside = await create("E");
    fixture.authorizeTeam([first, second, outside]);
    const external = fixture.host.repo.agentProfile(outside.id)!;
    fixture.host.repo.write(() =>
      fixture.host.repo.saveAgentProfile({
        ...external,
        lastAccountSummary: { ...external.lastAccountSummary!, organizationId: "external" },
      }),
    );
    const created = await fixture.client.command("agent.create", {
      workspaceId: fixture.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      authBindingOverride: { kind: "isolated_profile", profileId: first.id },
      text: "Private input",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    const session = await fixture.adapter.waitForSend(1, 1);
    finishTurn(session, "Done");
    const agent = () => fixture.host.repo.agent(agentId)!;
    await waitUntil(() => agent().state === "idle", 4000, "first account completed");
    const from = agent().accountHistory!.subject;
    const change = (profile: AgentProfile, source?: string) =>
      fixture.client.command("agent.configure", {
        agentId,
        model: null,
        effort: null,
        permissionMode: "auto",
        authBindingOverride: {
          kind: "isolated_profile",
          profileId: profile.id,
          expectedRevision: profile.configRevision!,
        },
        ...(source
          ? { transferConsent: { from: source, toReference: profile.id, toRevision: profile.configRevision! } }
          : {}),
      });
    for (const rejected of [await change(second), await change(second, "stale"), await change(outside, from)]) {
      expect(rejected.status).toBe("rejected");
    }
    expect(agent().accountTransfer).toBeFalsy();
    expect(fixture.adapter.sessions).toHaveLength(1);
    expect((await change(second, from)).status).toBe("accepted");
    expect(agent().accountTransfer?.from).toBe(from);
    const pair = await fixture.client.createPairCode();
    const paired = await fetch(fixture.origin + Routes.pair, {
      method: "POST",
      headers: { "content-type": "application/json", origin: fixture.origin },
      body: JSON.stringify({ code: pair.code }),
    });
    const cookie = paired.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("Missing browser session");
    const otherOperator = await fetch(fixture.origin + Routes.commands, {
      method: "POST",
      headers: { cookie, origin: fixture.origin, "content-type": "application/json" },
      body: JSON.stringify({
        type: "agent.send",
        commandId: "cmd-other-operator",
        agentId,
        text: "Another browser",
        mentions: [],
        mode: "queue",
      }),
    });
    expect(await otherOperator.json()).toMatchObject({ status: "rejected", error: { code: "invalid_state" } });
    const schedule = await fixture.client.command("schedule.create", {
      workspaceId: fixture.wsId,
      enabled: true,
      spec: {
        title: "Do not consume an interactive handoff",
        timeZone: "UTC",
        cadence: { kind: "hourly", minute: 0 },
        missedPolicy: "skip",
        target: { kind: "agent", agentId, text: "Unattended work" },
      },
    });
    const scheduleId = schedule.result!.scheduleId!;
    const scheduled = await fixture.client.command("schedule.run", { scheduleId, revision: 1 });
    const runId = scheduled.result!.runId!;
    const run = () => fixture.host.scheduler.getRun(runId)!;
    expect(run()).toMatchObject({ status: "held", reason: SCHEDULE_ACCOUNT_REVIEW, dispatchAt: null, turnId: null });
    await fixture.client.command("workRun.resume", { runId, revision: run().revision });
    await waitUntil(() => run().status === "held");
    expect(fixture.adapter.sessions).toHaveLength(1);
    expect(agent().accountTransfer?.from).toBe(from);
    const sent = await reviewedSend(fixture.client, agentId, "Continue");
    expect(sent.status).toBe("accepted");
    const next = await fixture.adapter.waitForSend(2, 1);
    expect(next.options.env?.CODEX_HOME).toBe(second.directory);
    expect(next.sent[0]?.text).toContain("Private input");
    expect(next.sent[0]?.text).not.toMatch(/Unattended work|Another browser/);
    expect(next.resumedFrom).toBeNull();
    expect(agent().accountTransfer).toBeNull();
    expect(agent().accountHistory?.subject).not.toBe(from);
    finishTurn(next, "Done");
    await waitUntil(() => agent().state === "idle", 4000, "second account completed");
    expect(run()).toMatchObject({ status: "held", dispatchAt: null, turnId: null });
    expect((await change(first, from)).status).toBe("rejected");
    const resumed = await fixture.client.command("workRun.resume", { runId, revision: run().revision });
    expect(resumed.status).toBe("accepted");
    await waitUntil(() => fixture.adapter.sessions.flatMap((entry) => entry.sent).length === 3);
    const scheduledSession = fixture.adapter.sessions.at(-1)!;
    expect(scheduledSession.options.env?.CODEX_HOME).toBe(second.directory);
    expect(scheduledSession.sent.at(-1)?.text).toContain("Unattended work");
    finishTurn(scheduledSession, "Done");
    await waitUntil(() => run().status === "completed");
    expect(
      fixture.adapter.sessions.flatMap((entry) => entry.sent).filter((entry) => entry.text.includes("Unattended work")),
    ).toHaveLength(1);
  });
  it("keeps the last actual pool member as the source until a confirmed manual send", async () => {
    const { host, adapter, client, agentId, pool, first, profiles, origin } = await startResumablePool(1, false);
    finishTurn(first, "Done");
    const agent = () => host.repo.agent(agentId)!;
    await waitUntil(() => agent().state === "idle");
    const source = agent().accountHistory!.lease!;
    const destination = pool.members[1]!;
    const change = () =>
      client.command("agent.switchAccount", {
        agentId,
        poolId: pool.id,
        memberId: destination.id,
        transferConsent: {
          fromMemberId: source.memberId,
          fromRevision: source.revision ?? null,
          poolRevision: pool.configRevision ?? null,
          toRevision: profiles[1]!.configRevision!,
        },
      });
    const confirmation = await change();
    expect(confirmation.status).toBe("accepted");
    expect(agent().accountTransfer?.commandId).toBe(confirmation.commandId);
    expect(host.runtime.prewarm(agentId)).toMatchObject({ status: "skipped" });
    expect(() => host.runtime.startTurn(agentId, { text: "Background update", mentions: [] })).toThrow(/handoff/);
    const token = host.agentAccess.issueSessionToken(agentId);
    const automated = await fetch(origin + Routes.commands, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "agent.send",
        commandId: "cmd-background-send",
        agentId,
        text: "Automated request",
        mentions: [],
        mode: "queue",
      }),
    });
    expect(await automated.json()).toMatchObject({ status: "rejected", error: { code: "invalid_state" } });
    expect(host.runtime.scheduledAccountNeedsReview(agentId)).toBe(true);
    expect(agent().accountTransfer?.commandId).toBe(confirmation.commandId);
    const undo = await client.command("agent.switchAccount", { agentId, poolId: pool.id, memberId: source.memberId });
    expect(undo.status).toBe("accepted");
    expect(agent().accountTransfer).toBeNull();
    expect(host.repo.pendingCarriedContext(agentId)).toBeNull();
    expect(host.runtime.scheduledAccountNeedsReview(agentId)).toBe(false);
    expect(adapter.sessions).toHaveLength(1);
    expect((await change()).status).toBe("accepted");
    const send = () => reviewedSend(client, agentId, "Next message");
    const start = adapter.start;
    adapter.start = async () => {
      throw new Error("Opening interrupted");
    };
    const interrupted = await send();
    await waitUntil(() => host.repo.latestTurn(agentId)?.status === "failed");
    expect(interrupted.status).toBe("accepted");
    expect(agent().accountTransfer).toBeNull();
    expect(host.runtime.scheduledAccountNeedsReview(agentId)).toBe(true);
    expect(adapter.sessions).toHaveLength(1);
    adapter.start = start;
    expect((await change()).status).toBe("accepted");
    expect((await send()).status).toBe("accepted");
    const next = await adapter.waitForSend(2);
    expect(next.options.env?.CODEX_HOME).toBe(profiles[1]!.directory);
    expect(next.sent[0]?.text).toContain("Continue the report");
    expect(next.sent[0]?.text).not.toMatch(/Automated request|Background update/);
    expect(agent().accountTransfer).toBeNull();
    finishTurn(next, "Done");
  });

  it.each([
    { skipContext: true, failed: true },
    { skipContext: true, failed: false },
    { skipContext: false, failed: false },
  ])("scopes handoff and title, skip=$skipContext failed=$failed", async ({ skipContext, failed }) => {
    const { host, adapter, client, agentId, pool, first, profiles } = await startResumablePool(1, false);
    await waitUntil(() => host.repo.latestTurn(agentId)?.nativeDispatched === true);
    if (failed) first.emit({ type: "error", code: "overloaded", message: "Busy", retryable: true });
    else finishTurn(first, "Private result A");
    await waitUntil(() => host.repo.agent(agentId)?.state === (failed ? "failed" : "idle"));
    const source = host.repo.agent(agentId)!.accountHistory!.lease!;
    const switched = await client.command("agent.switchAccount", {
      agentId,
      expectedConfig: (await client.agentIdentity!(agentId, {})).version,
      poolId: pool.id,
      memberId: pool.members[1]!.id,
      skipContext,
      transferConsent: {
        fromMemberId: source.memberId,
        fromRevision: source.revision ?? null,
        poolRevision: pool.configRevision ?? null,
        toRevision: profiles[1]!.configRevision!,
      },
    });
    expect(switched.status).toBe("accepted");
    const input = { agentId, text: "New draft B", mentions: [], mode: "queue" as const };
    const challenge = () => client.command("agent.send", input);
    const firstReview = await challenge();
    expect(firstReview.result?.skipContext).toBe(String(skipContext));
    const altered = await client.command(
      "agent.send",
      { ...input, text: "Unreviewed replacement", accountTransferConsent: { reviewCommandId: firstReview.commandId } },
      firstReview.result!.confirmCommandId!,
    );
    expect(altered.error?.code).toBe("account_changed");
    if (!skipContext) {
      const nextReview = await challenge();
      const itemId = host.repo.pendingCarriedContext(agentId)!.id;
      const edited = await client.command("agent.carriedContext.update", {
        agentId,
        itemId,
        markdown: "Reviewed history C",
      });
      expect(edited.status).toBe("accepted");
      const stale = await client.command(
        "agent.send",
        { ...input, accountTransferConsent: { reviewCommandId: nextReview.commandId } },
        nextReview.result!.confirmCommandId!,
      );
      expect(stale.error?.code).toBe("account_changed");
    }
    expect(adapter.sessions).toHaveLength(1);
    expect((await reviewedSend(client, agentId, input.text)).status).toBe("accepted");
    const next = await adapter.waitForSend(2);
    expect(next.sent[0]?.text).toContain(input.text);
    if (skipContext) {
      expect(next.sent[0]?.text).toBe(input.text);
      expect(next.sent[0]?.attachments ?? []).toEqual([]);
      expect(host.repo.agent(agentId)?.accountContextStart).toBe(2);
    } else expect(next.sent[0]?.text).toContain("Reviewed history C");
    // Only the destination supports title generation. The original pair
    // still exists locally even when the user removed it from the handoff.
    const title = vi.fn(async (_prompt: string, _preview?: string | null) => null);
    next.generateTitle = title;
    finishTurn(next, "Done");
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
    expect(title.mock.calls).toEqual([[input.text, "Done"]]);
    expect(host.repo.firstAgentMessagePair(agentId)).toEqual({
      userText: "Continue the report",
      assistantText: failed ? "Done" : "Private result A",
    });
  });

  it.each(["error", "legacy"] as const)("blocks resend when %s beats the native send acknowledgement", async (mode) => {
    let release!: () => void;
    const ack = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { host, adapter, client, agentId, first } = await startResumablePool(1, false, false, ack);
    try {
      if (mode === "error") {
        first.emit({ type: "error", code: "network_error", message: "synthetic-private-body", retryable: true });
      } else {
        first.emit({ type: "turn.done", status: "failed", message: "synthetic-private-body" });
      }
      await waitUntil(() => host.repo.latestTurn(agentId)?.status !== "running");
      const original = host.repo.latestTurn(agentId)!;
      expect(original.status).toBe("unknown");
      expect(original.nativeDispatched).toBeUndefined();
      expect(original.accountAttempts?.at(-1)?.outcome).toBe("unknown");
      expect(JSON.stringify(host.repo.eventsSinceRaw(0))).not.toContain("synthetic-private-body");
      const resendOf = { turnId: original.id, accountRevision: host.repo.agent(agentId)!.accountHistory!.revision };
      const input = { agentId, text: "Continue the report", mentions: [], mode: "queue" as const, resendOf };
      expect((await client.command("agent.send", input)).status).toBe("rejected");
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(host.repo.latestTurn(agentId)).toEqual(original);
      expect((await client.command("agent.send", input)).status).toBe("rejected");
      expect(host.repo.turns(agentId)).toHaveLength(1);
      expect(adapter.sessions.flatMap((session) => session.sent)).toHaveLength(1);
    } finally {
      release();
    }
  });

  it("rejects legacy failed network events without delivery evidence but allows explicit non-delivery", async () => {
    const { host, adapter, client, agentId, first } = await startResumablePool(1, false);
    await waitUntil(() => host.repo.latestTurn(agentId)?.nativeDispatched === true);
    first.emit({ type: "error", code: "network_error", message: "Network failure", retryable: true });
    await waitUntil(() => host.repo.latestTurn(agentId)?.status === "failed");
    const original = host.repo.latestTurn(agentId)!;
    const resendOf = { turnId: original.id, accountRevision: host.repo.agent(agentId)!.accountHistory!.revision };
    const input = { agentId, text: "Continue the report", mentions: [], mode: "queue" as const, resendOf };
    host.repo.write(() => host.repo.saveTurn({ ...original, nativeDispatched: undefined }));
    expect((await client.command("agent.send", input)).error?.code).toBe("account_changed");
    expect(adapter.sessions.flatMap((session) => session.sent)).toHaveLength(1);
    host.repo.write(() => host.repo.saveTurn({ ...original, nativeDispatched: false }));
    expect((await client.command("agent.send", input)).status).toBe("accepted");
    await waitUntil(() => adapter.sessions.flatMap((session) => session.sent).length === 2);
    finishTurn(adapter.sessions.at(-1)!, "Done");
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
  });

  it("allows one reviewed resend per failed input, including simultaneous windows", async () => {
    const { host, adapter, client, agentId, first } = await startResumablePool(1, false);
    first.emit({ type: "error", code: "overloaded", message: "Service unavailable", retryable: false });
    await waitUntil(() => host.repo.latestTurn(agentId)?.status === "failed");
    const original = host.repo.latestTurn(agentId)!;
    const resendOf = { turnId: original.id, accountRevision: host.repo.agent(agentId)!.accountHistory!.revision };
    const input = { agentId, text: "Continue the report", mentions: [], mode: "queue" as const, resendOf };
    expect((await client.command("agent.send", { ...input, text: "Different" })).status).toBe("rejected");
    expect(
      (await client.command("agent.send", { ...input, resendOf: { ...resendOf, accountRevision: "stale" } })).status,
    ).toBe("rejected");
    const results = await Promise.all([client.command("agent.send", input), client.command("agent.send", input)]);
    expect(results.map((r) => r.status).sort(), JSON.stringify(results)).toEqual(["accepted", "rejected"]);
    await waitUntil(() => adapter.sessions.flatMap((s) => s.sent).length === 2);
    expect(host.repo.pendingFollowUps(agentId)).toHaveLength(0);
    finishTurn(adapter.sessions.at(-1)!, "done");
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
    expect((await client.command("agent.send", input)).status).toBe("rejected");
    expect(host.repo.turns(agentId)).toHaveLength(2);
  });

  it("does not replace a pending handoff with a new pool policy even when automatic transfers are allowed", async () => {
    const { host, adapter, client, agentId, pool, first, profiles } = await startResumablePool();
    finishTurn(first, "Done");
    const agent = () => host.repo.agent(agentId)!;
    await waitUntil(() => agent().state === "idle");
    const source = agent().accountHistory!.lease!;
    const approval = await client.command("agent.switchAccount", {
      agentId,
      poolId: pool.id,
      memberId: pool.members[1]!.id,
      transferConsent: {
        fromMemberId: source.memberId,
        fromRevision: source.revision ?? null,
        poolRevision: pool.configRevision ?? null,
        toRevision: profiles[1]!.configRevision!,
      },
    });
    expect(approval.status).toBe("accepted");
    await client.pools.update(pool.id, { expectedRevision: pool.configRevision, maxSwitchesPerTurn: 2 });
    const sent = await client.command("agent.send", { agentId, text: "New input", mentions: [], mode: "queue" });
    await waitUntil(() => sent.status === "rejected" || agent().state !== "running" || adapter.sessions.length > 1);
    expect(adapter.sessions).toHaveLength(1);
    expect(agent().accountHistory?.lease?.memberId).toBe(source.memberId);
    expect(sent.error?.code).toBe("account_changed");
    expect(agent().accountTransfer?.commandId).toBe(approval.commandId);
  });

  it.each(["manual", "calendar"])("holds %s work until the original account is restored", async (trigger) => {
    let now = Date.UTC(2026, 11, 26, 8, 1);
    const { client, wsId, host, adapter, authorizeTeam } = await startPoolFixture({ scheduleNow: () => now });
    const create = (name: string) =>
      client.profiles.create({ name, executor: "codex", mode: "managed", cloneBaseConfig: false });
    const original = await create("C");
    const alternate = await create("D");
    authorizeTeam([original, alternate]);
    let expectedRevision: number | null = null;
    const bind = async (profileId: string) => {
      const saved = await client.bindings.upsert({
        executor: "codex",
        scope: { kind: "executor_default" },
        target: { kind: "isolated_profile", profileId },
        expectedRevision,
      });
      expectedRevision = saved.updatedAt;
      await waitUntil(() => host.executors.info("codex")?.readiness.status === "ready");
    };
    await bind(original.id);
    const created = await client.command("agent.create", {
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Private context",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    const session = await adapter.waitForSend(1, 1);
    finishTurn(session, "Done");
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
    const schedule = await client.command("schedule.create", {
      workspaceId: wsId,
      enabled: true,
      spec: {
        title: "Review account before sending",
        timeZone: "UTC",
        cadence: { kind: "hourly", minute: 0 },
        missedPolicy: "skip",
        target: { kind: "agent", agentId, text: "Scheduled message" },
      },
    });
    await bind(alternate.id);
    const scheduleId = schedule.result!.scheduleId!;
    if (trigger === "manual") {
      await client.command("schedule.run", { scheduleId, revision: 1 });
    } else {
      now = Date.UTC(2026, 11, 26, 9);
      expect(host.scheduler.schedule(scheduleId)?.nextAt).toBe(now);
      host.scheduler.tick();
    }
    const runs = host.scheduler.recentRuns().filter((entry) => entry.scheduleId === scheduleId);
    expect(runs).toHaveLength(1);
    const runId = runs[0]!.id;
    const run = () => host.scheduler.getRun(runId)!;
    expect(run()).toMatchObject({ status: "held", reason: SCHEDULE_ACCOUNT_REVIEW, dispatchAt: null, turnId: null });
    expect(host.scheduler.heldRunForAgent(agentId)).toBeNull();
    await client.command("workRun.resume", { runId, revision: run().revision });
    await waitUntil(() => run().status === "held");
    expect(adapter.sessions).toHaveLength(1);
    expect(session.sent).toHaveLength(1);
    await bind(original.id);
    expect(host.scheduler.resumeHeldRun(runId)).toBe(false);
    await client.command("workRun.resume", { runId, revision: run().revision });
    await waitUntil(() => adapter.sessions.flatMap((entry) => entry.sent).length === 2);
    const resumed = adapter.sessions.at(-1)!;
    expect(resumed.options.env?.CODEX_HOME).toBe(original.directory);
    expect(resumed.sent.at(-1)?.text).toContain("Scheduled message");
    finishTurn(resumed, "Done");
    await waitUntil(() => run().status === "completed");
  });

  it("never routes a shared start, native pool or pin using a default profile's catalog", async () => {
    const executor = "codex";
    const adapter = createControlledAdapter(executor);
    const probe = adapter.probe.bind(adapter);
    const account = (id: string): AccountSummary => ({
      id,
      provider: "openai",
      authKind: "subscription_oauth",
      source: "native_store",
      isActive: true,
      stableIdentity: true,
      organizationId: id,
      displayName: id,
      status: "active",
      email: null,
      orgOrWorkspace: null,
      plan: null,
      endpoint: null,
      expiresAt: null,
      rateLimits: {
        windows: [{ id: "hour", label: "Hour", usedPercent: 42, resetsAt: null }],
        ordinaryUsageAllowed: true,
        spendControlReached: false,
        updatedAt: Date.now(),
      },
    });
    let directory: string | undefined;
    adapter.probe = async (...args) => {
      const id = directory && args[1]?.CODEX_HOME === directory ? "profile" : "shared";
      return {
        ...(await probe(...args)),
        auth: {
          topology: "single-account",
          state: "authenticated",
          accounts: [account(id)],
          activeAccountId: id,
          canSwitchAccount: true,
          canLogout: true,
          supportsIsolatedProfiles: true,
          methods: [],
          manualCommand: null,
          lastCheckedAt: Date.now(),
        },
      };
    };
    const pins: string[] = [];
    adapter.auth = {
      canVerifyProfileIdentity: true,
      probeProfile: async () => ({ state: "authenticated", account: account("profile") }),
      pinAccount: ({ accountId }) => {
        pins.push(accountId);
        return { env: { TEST_ACCOUNT: accountId }, extraArgs: [] };
      },
    };
    const { host, client, wsId: workspaceId } = await startPoolFixture({ adapter });
    const profile = await client.profiles.create({
      executor,
      name: "Profile",
      mode: "managed",
      cloneBaseConfig: false,
    });
    directory = profile.directory;
    await client.profiles.probe(profile.id);
    const target = { kind: "isolated_profile" as const, profileId: profile.id };
    const binding = await client.bindings.upsert({ executor, scope: { kind: "executor_default" }, target });
    await client.bindings.upsert({
      executor,
      scope: { kind: "workspace", workspaceId },
      target: { kind: "native_default" },
    });
    const pool = await client.pools.create({
      executor,
      name: "Shared",
      members: [{ target: { kind: "native_default" } }],
    });
    const plan = () => host.accountPools.plan(pool, { workspaceId });
    const create = {
      executor,
      workspaceId,
      text: "Hello",
      mentions: [],
      parentId: null,
      model: null,
      effort: null,
      permissionMode: "ask" as const,
    };
    await host.executors.refreshOne(executor, { invalidate: true });
    expect(host.executors.info(executor)?.auth).toMatchObject({
      canPinAccount: false,
      activeAccountId: "profile",
      accounts: [{ source: "isolated_profile" }],
    });
    expect(plan().selected).toBeFalsy();
    expect(() => host.authResolver.resolveForTarget({ executor, workspaceId }, null)).toThrow();
    const pin = {
      kind: "native_account" as const,
      accountId: "profile",
      provider: "openai",
      organizationId: "profile",
    };
    for (const input of [
      create,
      { ...create, authBindingOverride: { kind: "account_pool" as const, poolId: pool.id } },
      { ...create, authBindingOverride: pin },
    ]) {
      const receipt = await client.command("agent.create", input);
      expect(receipt.status).toBe("rejected");
    }
    expect(adapter.sessions).toHaveLength(0);
    expect(pins).toEqual([]);
    const profileStart = await client.command("agent.create", { ...create, authBindingOverride: target });
    expect(profileStart.status, profileStart.error?.message).toBe("accepted");
    const first = await adapter.waitForSend(1);
    expect(first.options.env?.CODEX_HOME).toBe(directory);
    finishTurn(first, "Done");
    await waitUntil(() => host.repo.agent(profileStart.result!.agentId!)?.state === "idle");
    await client.bindings.remove(binding.id, binding.updatedAt);
    await host.executors.refreshOne(executor, { invalidate: true });
    expect(host.executors.info(executor)?.auth?.activeAccountId).toBe("shared");
    expect(plan().selected?.member.target.kind).toBe("native_default");
    const sharedStart = await client.command("agent.create", create);
    expect(sharedStart.status, sharedStart.error?.message).toBe("accepted");
    const second = await adapter.waitForSend(2);
    expect(second.options.env?.CODEX_HOME).toBeUndefined();
    expect(pins).toEqual([]);
    finishTurn(second, "Done");
  });

  it("pins without changing the shared login and recovers a dropped shared switch exactly once", async () => {
    const adapter = createControlledAdapter("codex");
    const probe = adapter.probe.bind(adapter);
    let active = "A";
    let switchCount = 0;
    let currentWorkspace: string | undefined;
    let destinationOrganization = "B";
    let destinationWorkspace: string | undefined;
    adapter.probe = async (...args) => ({
      ...(await probe(...args)),
      auth: {
        topology: "single-account",
        state: "authenticated",
        activeAccountId: active,
        canSwitchAccount: true,
        canLogout: false,
        supportsIsolatedProfiles: true,
        methods: [],
        manualCommand: null,
        lastCheckedAt: Date.now(),
        accounts: ["A", "B"].map((id) => ({
          id,
          stableIdentity: true,
          provider: "openai",
          authKind: "subscription_oauth",
          source: "native_store",
          status: id === active ? "active" : "available",
          isActive: id === active,
          email: "same@example.invalid",
          organizationId: id === "A" ? id : destinationOrganization,
          workspaceAccountId: id === "A" ? currentWorkspace : destinationWorkspace,
          displayName: "Same",
          orgOrWorkspace: null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
        })),
      },
    });
    adapter.auth = {
      pinAccount: ({ accountId }) => (accountId === "B" ? { env: { TEST_ACCOUNT: accountId }, extraArgs: [] } : null),
      switchAccount: async ({ accountId }) => {
        switchCount++;
        if (switchCount === 1) active = accountId;
      },
    };
    const fixture = await startPoolFixture({ adapter });
    const created = await fixture.client.command("agent.create", {
      workspaceId: fixture.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Private text",
      mentions: [],
      authBindingOverride: { kind: "native_account", accountId: "B", provider: "openai", organizationId: "B" },
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const sent = await adapter.waitForSend(1);
    expect(sent.options.env?.TEST_ACCOUNT).toBe("B");
    expect(active).toBe("A");
    expect(switchCount).toBe(0);
    finishTurn(sent, "Done");
    const agentId = created.result!.agentId!;
    await waitUntil(() => fixture.host.repo.agent(agentId)?.state === "idle");
    const attempts = fixture.host.repo.turns(agentId).at(-1)?.accountAttempts;
    expect(attempts).toMatchObject([{ source: "conversation", route: "native_account", outcome: "completed" }]);
    expect(JSON.stringify(attempts)).not.toMatch(/Private text|example\.invalid/);
    expect(fixture.host.repo.executorBindings()).toHaveLength(0);
    const writes: string[] = [];
    const client = createHostClient({
      baseUrl: fixture.origin,
      token: fixture.host.token,
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        if (init?.method === "POST" && response.ok) {
          writes.push(String(url));
          await response.body?.cancel();
          throw new TypeError("Dropped shared login response");
        }
        return response;
      },
    });
    await expect(
      client.agentAuth!.switchAccount("codex", {
        accountId: "B",
        provider: "openai",
        expectedActiveAccountId: "A",
        expectedActiveOrganizationId: "other",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(switchCount).toBe(0);
    const legacySwitch = () =>
      client.agentAuth!.switchAccount("codex", { accountId: "B", provider: "openai", expectedActiveAccountId: "A" });
    destinationOrganization = "other";
    await expect(legacySwitch()).rejects.toMatchObject({ status: 409, code: "account_changed" });
    destinationOrganization = "B";
    destinationWorkspace = "moved";
    await expect(legacySwitch()).rejects.toMatchObject({ status: 409, code: "account_changed" });
    expect(switchCount).toBe(0);
    // A different client refreshes the roster after the original selection.
    // A legacy request can still name W2, but cannot prove the selected organization.
    destinationWorkspace = "W2";
    await fixture.host.executors.refreshOne("codex", { invalidate: true });
    const previousSelection = { accountId: "B", provider: "openai", workspaceAccountId: "W2" };
    const review = (id: string) => ({
      activeAccountId: id,
      activeProvider: "openai",
      organizationId: id,
      workspaceAccountId: null,
      expectedBindingRevision: null,
      expectedProfileRevision: null,
    });
    destinationOrganization = "other";
    await fixture.host.executors.refreshOne("codex", { invalidate: true });
    expect(fixture.host.executors.info("codex")?.auth?.accounts[1]?.organizationId).toBe("other");
    await expect(client.agentAuth!.switchAccount("codex", previousSelection)).rejects.toMatchObject({
      status: 409,
      code: "account_changed",
    });
    for (const selection of [
      { ...previousSelection, review: review("A") },
      { ...previousSelection, organizationId: "B", review: review("A") },
      { accountId: "B", provider: "openai", organizationId: "other", review: review("A") },
    ]) {
      await expect(client.agentAuth!.switchAccount("codex", selection)).rejects.toMatchObject({
        status: 409,
        code: "account_changed",
      });
    }
    expect(switchCount).toBe(0);
    expect(active).toBe("A");
    destinationOrganization = "B";
    destinationWorkspace = undefined;
    currentWorkspace = "W2";
    await fixture.host.executors.refreshOne("codex", { invalidate: true });
    expect(fixture.host.executors.info("codex")?.auth?.accounts[0]?.workspaceAccountId).toBe("W2");
    await expect(
      client.agentAuth!.switchAccount("codex", {
        accountId: "B",
        provider: "openai",
        organizationId: "B",
        workspaceAccountId: null,
        expectedActiveAccountId: "A",
        expectedActiveOrganizationId: "A",
        expectedActiveProvider: "openai",
        expectedActiveWorkspaceAccountId: "W1",
        review: {
          activeAccountId: "A",
          activeProvider: "openai",
          organizationId: "A",
          workspaceAccountId: "W1",
          expectedBindingRevision: null,
          expectedProfileRevision: null,
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "account_changed" });
    expect(switchCount).toBe(0);
    currentWorkspace = undefined;
    await fixture.host.executors.refreshOne("codex", { invalidate: true });
    const confirmed = await client.agentAuth!.switchAccount("codex", {
      accountId: "B",
      provider: "openai",
      organizationId: "B",
      workspaceAccountId: null,
      expectedActiveOrganizationId: "A",
      expectedActiveAccountId: "A",
      review: review("A"),
    });
    expect(confirmed.executor?.auth?.activeAccountId).toBe("B");
    expect(writes).toHaveLength(1);
    expect(switchCount).toBe(1);
    await expect(
      client.agentAuth!.switchAccount("codex", {
        accountId: "B",
        provider: "openai",
        organizationId: "B",
        workspaceAccountId: null,
        review: review("A"),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(switchCount).toBe(1);
    await expect(
      client.agentAuth!.switchAccount("codex", {
        accountId: "A",
        provider: "openai",
        organizationId: "A",
        workspaceAccountId: null,
        review: review("B"),
      }),
    ).resolves.toMatchObject({ ok: false, readback: "mismatch" });
    expect(switchCount).toBe(2);
    expect(active).toBe("B");
  });
  it("keeps a reviewed draft out of dispatch when its pool, profile or credential changed or disappeared", async () => {
    const { client, wsId, adapter, authorizeTeam } = await startPoolFixture();
    const profile = await client.profiles.create({
      name: "Team",
      executor: "codex",
      mode: "managed",
      cloneBaseConfig: false,
    });
    authorizeTeam([profile]);
    const pool = await client.pools.create({
      executor: "codex",
      name: "Reviewed",
      members: [{ target: { kind: "isolated_profile", profileId: profile.id } }],
    });
    const credential = await client.vault.create({
      label: "Reviewed key",
      kind: "api_key",
      provider: "openai",
      secrets: { apiKey: "example-credential-for-test" },
    });
    const input = {
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto" as const,
      parentId: null,
      text: "Keep this draft",
      mentions: [],
    };
    for (const authBindingOverride of [
      { kind: "account_pool", poolId: "removed", expectedRevision: null },
      { kind: "account_pool", poolId: pool.id, expectedRevision: "stale" },
      { kind: "isolated_profile", profileId: "removed", expectedRevision: null },
      { kind: "isolated_profile", profileId: profile.id, expectedRevision: "stale" },
      { kind: "host_credential", credentialId: "removed", expectedRevision: null },
      { kind: "host_credential", credentialId: credential.id, expectedRevision: "stale" },
    ] as const) {
      const result = await client.command("agent.create", { ...input, authBindingOverride });
      expect(result).toMatchObject({ status: "rejected", error: { code: "account_changed" } });
    }
    expect((await client.snapshot()).agents).toHaveLength(0);
    expect(adapter.sessions).toHaveLength(0);
    const accepted = await client.command("agent.create", {
      ...input,
      authBindingOverride: { kind: "account_pool", poolId: pool.id, expectedRevision: pool.configRevision ?? null },
    });
    expect(accepted.status).toBe("accepted");
    const session = await adapter.waitForSend(1);
    expect(session.options.env?.CODEX_HOME).toBe(profile.directory);
    finishTurn(session, "Done");
  });

  it("recovers a dropped first send and deduplicates the original command on the same isolated account", async () => {
    const fixture = await startPoolFixture({ executor: "codex" });
    const profile = await fixture.client.profiles.create({
      executor: "codex",
      name: "Team",
      mode: "managed",
      cloneBaseConfig: false,
    });
    fixture.authorizeTeam([profile]);
    let submissions = 0;
    const unreliable = createHostClient({
      baseUrl: fixture.origin,
      token: fixture.host.token,
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        if (init?.method === "POST" && response.ok) {
          submissions++;
          await response.body?.cancel();
          throw new TypeError("Missing acknowledgement");
        }
        return response;
      },
    });
    const commandId = "75331b43-6bfe-4316-ab45-281fc4839d12";
    const input = {
      workspaceId: fixture.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto" as const,
      parentId: null,
      authBindingOverride: {
        kind: "isolated_profile" as const,
        profileId: profile.id,
        expectedRevision: profile.configRevision ?? null,
      },
      text: "Private task input",
      mentions: [],
    };
    await expect(unreliable.command("agent.create", input, commandId)).rejects.toMatchObject({ commandId });
    const receipt = await unreliable.getReceipt!(commandId);
    expect(receipt?.status).toBe("accepted");
    expect(JSON.stringify(receipt)).not.toContain(input.text);
    expect(submissions).toBe(1);
    const sent = await fixture.adapter.waitForSend(1);
    expect(sent.options.env?.CODEX_HOME).toBe(profile.directory);
    expect(await fixture.client.command("agent.create", input, commandId)).toEqual(receipt);
    expect(fixture.adapter.sessions).toHaveLength(1);
    expect(sent.sent).toHaveLength(1);
    finishTurn(sent, "Done");
    await waitUntil(() => fixture.host.repo.agent(receipt!.result!.agentId!)?.state === "idle");
    expect(fixture.host.repo.executorBindings()).toHaveLength(0);
  });
  it("recovers a lost review response with the original payload, even after another edit and restart", async () => {
    const fixture = await startPoolFixture();
    const { host, client, wsId } = fixture;
    const change = {
      action: "bind" as const,
      input: {
        executor: "codex",
        scope: { kind: "workspace" as const, workspaceId: wsId },
        target: { kind: "native_default" as const },
        envOverrides: { HTTPS_PROXY: "private-proxy-value" },
        customBinary: "/synthetic/not-for-receipts",
      },
    };
    let writes = 0;
    let reads = 0;
    let dropped = "";
    const unreliable = createHostClient({
      baseUrl: fixture.origin,
      token: host.token,
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        const id = new URL(String(url)).searchParams.get("commandId");
        if (init?.method === "POST" && id && response.ok) {
          dropped = id;
          writes++;
          await response.body?.cancel();
          throw new TypeError("Dropped review response");
        }
        if (String(url).includes("/receipts/")) reads++;
        return response;
      },
    });
    const cursor = host.repo.lastSeq();
    const preview = await unreliable.bindings!.review!(change);
    expect(preview.status).toBe("preview");
    expect(writes).toBe(0);
    expect(host.repo.executorBindings()).toEqual([]);
    const commit = { ...change, version: preview.version! };
    const requested = newCommandId();
    const result = await unreliable.bindings!.review!(commit, undefined, requested);
    expect(dropped).toBe(requested);
    expect(await client.getReceipt!(`account-${requested}`)).toBeNull();
    expect(result.status).toBe("applied");
    expect(writes).toBe(1);
    expect(reads).toBe(1);
    const receipt = await client.getReceipt!(dropped);
    const subtle = vi.spyOn(globalThis.crypto, "subtle", "get").mockReturnValue(undefined as unknown as SubtleCrypto);
    try {
      await expect(client.bindings.recoverReview!(dropped, commit)).resolves.toEqual(result);
      await expect(
        client.bindings.recoverReview!(dropped, { ...commit, version: "0".repeat(64) }),
      ).rejects.toMatchObject({ commandId: dropped });
    } finally {
      subtle.mockRestore();
    }
    expect(writes).toBe(1);
    expect(receipt?.status).toBe("accepted");
    expect(JSON.stringify(receipt)).not.toMatch(/private-proxy-value|not-for-receipts/);
    const review = client.bindings.review!;
    const conflict = { ...commit, input: { ...commit.input, customBinary: null } };
    await expect(review(conflict, undefined, dropped)).rejects.toMatchObject({ status: 409 });
    await expect(review({ ...commit, version: "0".repeat(64) }, undefined, dropped)).rejects.toMatchObject({
      status: 409,
    });
    await expect(client.bindings.recoverReview!(dropped, conflict)).rejects.toMatchObject({ commandId: dropped });
    await expect(
      Promise.all([review(commit, undefined, dropped), review(commit, undefined, dropped)]),
    ).resolves.toEqual([result, result]);
    expect(host.repo.eventsSince(cursor).filter((event) => event.type === "bindings.updated")).toHaveLength(1);
    await client.bindings.upsert({
      ...change.input,
      expectedRevision: result.binding!.updatedAt!,
      customBinary: "/synthetic/replacement",
    });
    await fixture.closeServer();
    await fixture.closeHost();
    const reopened = await startPoolFixture({ home: fixture.home });
    await expect(reopened.client.bindings.recoverReview!(dropped, commit)).resolves.toEqual(result);
    await expect(reopened.client.bindings.review!(commit, undefined, dropped)).resolves.toEqual(result);
    expect(reopened.host.repo.executorBindings()[0]?.customBinary).toBe("/synthetic/replacement");
  });

  it("requires the original grant and payload when reconciling submissions and account reviews", async () => {
    const { origin, client: operator, wsId, adapter, host } = await startPoolFixture();
    const capabilities = ["read", "operate", "admin"] as const;
    const invitation = await operator.deviceAccess!.invite({
      scope: "full",
      workspaceIds: [],
      capabilities: [...capabilities],
      lanOrigin: origin,
      relay: false,
    });
    const local = () => fetch;
    const checked = await inspectHostInvitation(invitation, local);
    const pending = await prepareDeviceRedemption(checked, "Account reviewer");
    const device = await redeemHostInvitation(checked.invitation, pending, local);
    const client = createHostClient({ baseUrl: origin, device });
    const change = {
      action: "bind" as const,
      input: {
        executor: "codex",
        scope: { kind: "workspace" as const, workspaceId: wsId },
        target: { kind: "native_default" as const },
      },
    };
    const review = client.bindings!.review!;
    const input = { ...change, version: (await review(change)).version! };
    const id = newCommandId();
    const result = await review(input, undefined, id);
    await expect(operator.getReceipt!(id)).resolves.toMatchObject({ status: "accepted" });
    await expect(operator.bindings.recoverReview!(id, input)).rejects.toMatchObject({ commandId: id });
    await expect(client.bindings!.recoverReview!(id, input)).resolves.toEqual(result);
    const draft = {
      type: "agent.create" as const,
      commandId: newCommandId(),
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask" as const,
      parentId: null,
      text: "First draft",
      mentions: [],
    };
    const { type, commandId, ...body } = draft;
    const receipt = await client.command(type, body, commandId);
    expect(receipt.status).toBe("accepted");
    const session = await adapter.waitForSend(1);
    await expect(client.recoverSubmission!(draft)).resolves.toEqual(receipt);
    await expect(client.recoverSubmission!({ ...draft, text: "Changed draft" })).rejects.toMatchObject({ commandId });
    const originalScope = { hostId: device.hostId, dataEpoch: device.dataEpoch };
    await expect(operator.recoverSubmission!(draft, undefined, originalScope)).rejects.toMatchObject({ commandId });
    await expect(
      client.recoverSubmission!(draft, undefined, { ...originalScope, grantId: "different" }),
    ).rejects.toMatchObject({ commandId });
    finishTurn(session, "Done");
    const agentId = receipt.result!.agentId!;
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
    const turn = { agentId, mode: "queue" as const, mentions: [], text: "Follow up" };
    const send = await client.command("agent.send", turn, newAccountCommandId());
    const original = { type: "agent.send" as const, commandId: send.commandId, ...turn };
    await adapter.waitForSend(1, 2);
    await expect(client.recoverSubmission!({ ...original, mode: "steer" })).rejects.toMatchObject({
      commandId: send.commandId,
    });
    await expect(client.recoverSubmission!({ ...original, text: "Other" })).rejects.toMatchObject({
      commandId: send.commandId,
    });
    await expect(client.recoverSubmission!(original)).resolves.toEqual(send);
    finishTurn(session, "Done again");
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
    expect((await operator.command("agent.archive", { agentId, archived: true })).status).toBe("accepted");
    const rejectedInput = { ...turn, text: "Archived conversation" };
    const denied = await client.command("agent.send", rejectedInput, newAccountCommandId());
    expect(denied).toMatchObject({ status: "rejected", result: null, error: { code: "archived" } });
    expect(host.repo.receiptBinding(denied.commandId)?.ordinaryCommand).toBe(true);
    await operator.deviceAccess!.update!(device.grant.id, { capabilities: ["read"] });
    await expect(
      client.recoverSubmission!({ type: "agent.send", commandId: denied.commandId, ...rejectedInput }),
    ).resolves.toEqual(denied);
    await expect(client.getReceipt!(id)).resolves.toBeNull();
    await expect(client.getReceipt!(send.commandId)).resolves.toEqual(send);
    await expect(client.bindings!.recoverReview!(id, input)).rejects.toMatchObject({ commandId: id });
    await expect(client.recoverSubmission!(original)).resolves.toEqual(send);
    await operator.deviceAccess!.update!(device.grant.id, { capabilities: [...capabilities] });
    await expect(client.bindings!.recoverReview!(id, input)).resolves.toEqual(result);
    await operator.deviceAccess!.revoke(device.grant.id);
    await expect(client.recoverSubmission!(original)).rejects.toMatchObject({ status: 401 });
    host.repo.pruneReceipts(0);
    expect(host.repo.receiptBinding(denied.commandId)).toBeNull();
    expect(host.repo.getKv(`receipt.command.${denied.commandId}`)).toBeNull();
    expect(host.repo.executorBindings()).toHaveLength(1);
    expect(session.sent).toHaveLength(2);
  });

  it("keeps a pre-commit disconnect unconfirmed and coalesces simultaneous reviews with one command ID", async () => {
    const { host, origin, client, wsId } = await startPoolFixture();
    const change = {
      action: "bind" as const,
      input: {
        executor: "codex",
        scope: { kind: "workspace" as const, workspaceId: wsId },
        target: { kind: "native_default" as const },
      },
    };
    const review = client.bindings.review!;
    const commit = { ...change, version: (await review(change)).version! };
    const legacy = (input: unknown, query = "") =>
      fetch(origin + AccountVaultRoutes.accountChange + query, {
        method: "POST",
        headers: { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" },
        body: JSON.stringify(input),
      });
    for (const body of [change, commit]) {
      const rejected = await legacy(body);
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({ error: { code: "account_review_unsupported" } });
    }
    for (const query of ["", "?commandId=c-invalid", "?commandId=c---------------------------------"])
      expect((await legacy({ ...commit, reviewProtocol: 1 }, query)).status).toBe(400);
    const id = newAccountCommandId();
    expect(id).toMatch(/^account-c-[\da-f-]{32,36}$/);
    let posts = 0;
    const offline = createHostClient({
      baseUrl: origin,
      token: host.token,
      fetch: async (url, init) => {
        if (init?.method !== "POST") return fetch(url, init);
        posts++;
        throw new TypeError("Disconnected before commit");
      },
    });
    await expect(offline.bindings!.review!(commit, undefined, id)).rejects.toMatchObject({
      name: "CommandOutcomeUnknownError",
      commandId: id,
    });
    expect(posts).toBe(1);
    expect(await client.getReceipt!(id)).toBeNull();
    expect(host.repo.executorBindings()).toEqual([]);
    const cursor = host.repo.lastSeq();
    const [first, second] = await Promise.all([review(commit, undefined, id), review(commit, undefined, id)]);
    expect(first).toEqual(second);
    expect(host.repo.eventsSince(cursor).filter((event) => event.type === "bindings.updated")).toHaveLength(1);
  });

  it("keeps non-destructive legacy writes but rejects stale edits and deletes across two windows", async () => {
    const { host, client, origin, wsId } = await startPoolFixture();
    const second = createHostClient({ baseUrl: origin, token: host.token }).bindings!;
    const headers = { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" };
    const legacy = (input: unknown, path: string = AccountVaultRoutes.bindings) =>
      fetch(origin + path, { method: "POST", headers, body: JSON.stringify(input) });
    const executor = "codex";
    const profile = async (name: string) => {
      const { id } = await client.profiles.create({ executor, name, mode: "managed", cloneBaseConfig: false });
      return { kind: "isolated_profile" as const, profileId: id };
    };
    const first = await profile("First");
    const next = await profile("Second");
    const projectId = host.repo.workspace(wsId)!.projectId;
    const scopes = [
      { kind: "executor_default" },
      { kind: "project", projectId },
      { kind: "workspace", workspaceId: wsId },
    ] as const;
    expect(host.executors.info(executor)?.accountLifecycle?.bindingLaunch).toBe(true);
    for (const scope of scopes) {
      const initial = { executor, scope, target: first, envOverrides: { EXTRA: "keep" } };
      expect((await legacy(initial)).status).toBe(200);
      const old = {
        ...initial,
        customBinary: "/synthetic/first",
        envOverrides: { EXTRA: "keep", HTTP_PROXY: "http-one", HTTPS_PROXY: "https-one" },
      };
      expect((await legacy(old)).status).toBe(200);
      expect((await legacy(old)).status).toBe(200);
      const before = (await client.bindings.list(executor)).find((row) => row.scope.kind === scope.kind)!;
      expect(before).toMatchObject(old);
      const updated = await second.upsert({
        executor,
        scope,
        target: next,
        expectedRevision: before.updatedAt,
        customBinary: "/synthetic/second",
        envOverrides: { EXTRA: "keep", HTTP_PROXY: "http-two", HTTPS_PROXY: "https-two" },
      });
      const cursor = host.repo.lastSeq();
      const stale = { ...old, envOverrides: { ...old.envOverrides, HTTPS_PROXY: "edited" } };
      const conflict = await legacy(stale);
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: { code: "binding_changed" } });
      // The same target cannot authorize destructive launch edits either.
      for (const edit of [
        { target: first },
        { target: next, envOverrides: { EXTRA: "keep" } },
        { target: next, envOverrides: { ...updated.envOverrides, EXTRA: "lost" } },
        { target: next, customBinary: null },
        { target: next, customBinary: "/synthetic/old" },
      ])
        expect((await legacy({ executor, scope, ...edit })).status).toBe(409);
      expect((await fetch(origin + AccountVaultRoutes.binding(updated.id), { method: "DELETE", headers })).status).toBe(
        409,
      );
      const patch = { executor, scope, expectedRevision: before.updatedAt, envPatch: { HTTPS_PROXY: "edited" } };
      await expect(client.bindings.updateLaunch!(patch)).rejects.toMatchObject({
        status: 409,
        code: "binding_changed",
      });
      expect((await legacy({ ...patch, expectedRevision: undefined }, AccountVaultRoutes.bindingLaunch)).status).toBe(
        400,
      );
      expect((await legacy({ ...patch, target: first }, AccountVaultRoutes.bindingLaunch)).status).toBe(400);
      expect(host.repo.executorBinding(before.id)).toEqual(updated);
      expect(host.repo.eventsSince(cursor).filter((event) => event.type === "bindings.updated")).toHaveLength(0);

      const launch = { ...patch, expectedRevision: updated.updatedAt };
      const results = await Promise.allSettled([
        client.bindings.updateLaunch!(launch),
        second.updateLaunch!({ ...launch, envPatch: { HTTPS_PROXY: null } }),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({
        reason: { status: 409, code: "binding_changed" },
      });
      const current = host.repo.executorBinding(before.id)!;
      expect(current.target).toEqual(next);
      expect(current.customBinary).toBe(updated.customBinary);
      expect(current.envOverrides).toEqual({
        EXTRA: "keep",
        HTTP_PROXY: "http-two",
        ...(results[0].status === "fulfilled" ? { HTTPS_PROXY: "edited" } : {}),
      });
      expect(host.repo.eventsSince(cursor).filter((event) => event.type === "bindings.updated")).toHaveLength(1);
      await second.remove(current.id, current.updatedAt);
      const inherited = host.repo.executorBinding(current.id)!;
      expect(inherited.inheritAuth).toBe(true);
      expect((await legacy(stale)).status).toBe(409);
      expect((await legacy({ executor, scope, target: { kind: "native_default" }, inheritAuth: false })).status).toBe(
        409,
      );
      expect(host.repo.executorBinding(current.id)).toEqual(inherited);
      const edited = await client.bindings.updateLaunch!({
        executor,
        scope,
        customBinary: null,
        expectedRevision: inherited.updatedAt,
      });
      expect(edited).toMatchObject({ inheritAuth: true, customBinary: null, envOverrides: current.envOverrides });
    }
  });

  it("rejects same-target legacy restores of cleared launch fields at every scope", async () => {
    const fixture = await startPoolFixture();
    const { host, client, origin, wsId } = fixture;
    const executor = "codex";
    const target = { kind: "native_account" as const, accountId: "first" };
    const scopes = [
      { kind: "executor_default" },
      { kind: "project", projectId: host.repo.workspace(wsId)!.projectId },
      { kind: "workspace", workspaceId: wsId },
    ] as const;
    const legacy = (input: unknown) =>
      fetch(origin + AccountVaultRoutes.bindings, {
        method: "POST",
        headers: { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" },
        body: JSON.stringify(input),
      });
    const customBinary = "/synthetic/old";
    const envOverrides = { EXTRA: "keep", HTTP_PROXY: "http-old", HTTPS_PROXY: "https-old" };
    const save = vi.spyOn(host.repo, "saveExecutorBinding");
    for (const scope of scopes) {
      const base = { executor, scope, target };
      const old = { ...base, customBinary, envOverrides };
      await client.bindings.upsert(base);
      // A clear in another scope must not block a genuinely new setting here.
      expect((await legacy(old)).status).toBe(200);
      const before = host.repo.executorBindings(executor).find((row) => row.scope.kind === scope.kind)!;
      const cleared = await client.bindings.updateLaunch!({
        executor,
        scope,
        expectedRevision: before.updatedAt,
        customBinary: null,
        envPatch: { HTTP_PROXY: null, HTTPS_PROXY: null },
      });
      expect(cleared).toMatchObject({ ...base, customBinary: null });
      expect(cleared.envOverrides).toEqual({ EXTRA: "keep" });
      const cursor = host.repo.lastSeq();
      save.mockClear();
      for (const stale of [
        old,
        { ...base, customBinary },
        { ...base, envOverrides: { EXTRA: "keep", HTTP_PROXY: "http-old" } },
        { ...base, envOverrides: { EXTRA: "keep", HTTPS_PROXY: "edited" } },
      ]) {
        const response = await legacy(stale);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: "binding_changed" } });
      }
      expect(save).not.toHaveBeenCalled();
      expect(host.repo.executorBinding(before.id)).toEqual(cleared);
      expect(host.repo.eventsSince(cursor).filter((event) => event.type === "bindings.updated")).toHaveLength(0);
      expect((await legacy({ ...base, customBinary: null, envOverrides: cleared.envOverrides })).status).toBe(200);
      expect((await legacy({ ...base, envOverrides: { EXTRA: "keep", NEW: "allowed" } })).status).toBe(200);
    }
    save.mockRestore();

    await fixture.closeServer();
    await fixture.closeHost();
    const reopened = await startPoolFixture({ home: fixture.home });
    const bindings = reopened.host.repo.executorBindings(executor);
    expect(bindings).toHaveLength(scopes.length);
    for (const binding of bindings) {
      const input = { executor, scope: binding.scope, target, customBinary };
      await expect(reopened.client.bindings.upsert(input)).rejects.toMatchObject({
        status: 409,
        code: "binding_changed",
      });
      const restored = await reopened.client.bindings.upsert({ ...input, expectedRevision: binding.updatedAt });
      expect(restored.customBinary).toBe(customBinary);
      expect(restored.envOverrides).toEqual({ EXTRA: "keep", NEW: "allowed" });
      await expect(reopened.client.bindings.upsert(input)).resolves.toEqual(restored);
      await expect(
        reopened.client.bindings.upsert({ ...input, envOverrides: { ...restored.envOverrides, HTTP_PROXY: "late" } }),
      ).rejects.toMatchObject({ status: 409, code: "binding_changed" });
    }
  });

  it("prevents stale resurrection after restoring a bare binding, including after restart", async () => {
    const fixture = await startPoolFixture();
    const input = {
      executor: "codex",
      scope: { kind: "workspace" as const, workspaceId: fixture.wsId },
      target: { kind: "native_account" as const, accountId: "first" },
    };
    const proposal = { action: "bind" as const, input };
    const { version } = await fixture.client.bindings.review!(proposal);
    const before = await fixture.client.bindings.upsert(input);
    await fixture.client.bindings.remove(before.id, before.updatedAt);
    expect(fixture.host.repo.executorBindings()).toEqual([]);
    await expect(fixture.client.bindings.review!({ ...proposal, version: version! })).rejects.toMatchObject({
      status: 409,
      code: "command_conflict",
    });
    await fixture.closeServer();
    await fixture.closeHost();
    const { client, host } = await startPoolFixture({ home: fixture.home });
    await expect(client.bindings.upsert({ ...input, envOverrides: { HTTPS_PROXY: "late" } })).rejects.toMatchObject({
      status: 409,
      code: "binding_changed",
    });
    expect(host.repo.executorBindings()).toEqual([]);
    const launch = await client.bindings.updateLaunch!({
      executor: input.executor,
      scope: input.scope,
      expectedRevision: null,
      customBinary: "/synthetic/current",
    });
    expect(launch.inheritAuth).toBe(true);
    expect(launch.updatedAt).toBeGreaterThan(before.updatedAt);
    await expect(client.bindings.upsert({ ...input, expectedRevision: before.updatedAt })).rejects.toMatchObject({
      status: 409,
    });
    const restored = await client.bindings.upsert({ ...input, expectedRevision: launch.updatedAt });
    expect(restored.target).toEqual(input.target);
    expect(restored.customBinary).toBe(launch.customBinary);
  });

  it("compares the reviewed binding, then the committed revision on undo, without returning launch data", async () => {
    const { host, client, wsId, origin } = await startPoolFixture();
    const scope = { kind: "workspace" as const, workspaceId: wsId };
    const executor = "codex";
    const other = createHostClient({ baseUrl: origin, token: host.token }).bindings!;
    const review = client.bindings.review!;
    const initial = await client.bindings.upsert({
      executor,
      scope,
      target: { kind: "native_account", accountId: "synthetic-first" },
      customBinary: "/synthetic/first",
      envOverrides: { HTTP_PROXY: "same", HTTPS_PROXY: "first", EXTRA: "first" },
    });
    const remove = { action: "unbind" as const, id: initial.id, expectedRevision: initial.updatedAt };
    const stale = { ...remove, version: (await review(remove)).version! };
    const latest = await other.updateLaunch!({
      executor,
      scope,
      expectedRevision: initial.updatedAt,
      customBinary: "/synthetic/second",
      envPatch: { HTTPS_PROXY: "second", EXTRA: "second" },
    });
    const cursor = host.repo.lastSeq();
    const command = newAccountCommandId();
    await expect(review(stale, undefined, command)).rejects.toMatchObject({
      status: 409,
      code: "command_conflict",
      detail: {
        kind: "binding_review_conflict",
        reason: "revision",
        baseline: "preview",
        changes: [
          { field: "customBinary", before: "set", current: "set" },
          { field: "httpsProxy", before: "set", current: "set" },
          { field: "environment", before: "set", current: "set" },
        ],
      },
    });
    await expect(review({ ...stale, expectedRevision: initial.updatedAt - 1 })).rejects.toMatchObject({
      status: 409,
      detail: { baseline: "unknown", changes: [] },
    });
    expect(await client.getReceipt!(command)).toBeNull();
    expect(host.repo.eventsSince(cursor).filter((event) => event.type === "bindings.updated")).toEqual([]);
    expect(host.repo.executorBinding(initial.id)).toEqual(latest);

    const fresh = { ...remove, expectedRevision: latest.updatedAt };
    const commit = { ...fresh, version: (await review(fresh)).version! };
    const saved = newAccountCommandId();
    const after = await review(commit, undefined, saved);
    const revision = after.binding!.updatedAt!;
    const replacement = await other.upsert({
      executor,
      scope,
      expectedRevision: revision,
      target: { kind: "native_account", accountId: "synthetic-second" },
    });
    await expect(review(commit, undefined, saved)).resolves.toEqual(after);
    await expect(review(stale, undefined, saved)).rejects.toMatchObject({
      code: "command_conflict",
      detail: undefined,
    });
    await expect(
      review({
        action: "bind",
        input: { executor, scope, target: initial.target, expectedRevision: revision },
      }),
    ).rejects.toMatchObject({
      status: 409,
      detail: {
        reason: "revision",
        baseline: "revision",
        changes: [{ field: "authentication", before: "inherited", current: "native_account" }],
      },
    });
    expect(host.repo.executorBinding(initial.id)).toEqual(replacement);
  });

  it("distinguishes a changed parent from an expired preview with no provable field changes", async () => {
    const fixture = await startPoolFixture();
    const { client, wsId } = fixture;
    const executor = "codex";
    const scope = { kind: "executor_default" as const };
    const target = { kind: "native_account" as const, accountId: "synthetic-first" };
    const parent = await client.bindings.upsert({ executor, scope, target });
    const child = await client.bindings.upsert({
      executor,
      scope: { kind: "workspace", workspaceId: wsId },
      target: { kind: "native_default" },
    });
    const edit = { action: "unbind" as const, id: child.id, expectedRevision: child.updatedAt };
    const request = { ...edit, version: (await client.bindings.review!(edit)).version! };
    await client.bindings.upsert({
      executor,
      scope,
      target: { ...target, accountId: "synthetic-second" },
      expectedRevision: parent.updatedAt,
    });
    await expect(client.bindings.review!(request)).rejects.toMatchObject({
      status: 409,
      detail: {
        reason: "version",
        baseline: "preview",
        changes: [{ field: "parent", before: "native_account", current: "native_account" }],
      },
    });
    const second = { ...edit, version: (await client.bindings.review!(edit)).version! };
    const projectId = fixture.host.repo.workspace(wsId)!.projectId;
    await client.bindings.upsert({
      executor,
      scope: { kind: "project", projectId },
      target: { ...target, accountId: "synthetic-second" },
    });
    await expect(client.bindings.review!(second)).rejects.toMatchObject({
      status: 409,
      detail: {
        baseline: "preview",
        changes: [{ field: "parentSource", before: "executor_default", current: "project" }],
      },
    });
    const third = { ...edit, version: (await client.bindings.review!(edit)).version! };
    const defaultRow = fixture.host.repo.executorBinding(parent.id)!;
    await client.bindings.updateLaunch!({
      executor,
      scope,
      expectedRevision: defaultRow.updatedAt,
      customBinary: "new",
    });
    await expect(client.bindings.review!(third)).rejects.toMatchObject({
      status: 409,
      detail: { reason: "version", baseline: "preview", changes: [] },
    });
    await fixture.closeServer();
    await fixture.closeHost();
    const reopened = await startPoolFixture({ home: fixture.home });
    await expect(reopened.client.bindings.review!(request)).rejects.toMatchObject({
      status: 409,
      detail: { reason: "version", baseline: "unknown", changes: [] },
    });
    expect(reopened.host.repo.executorBinding(child.id)).toEqual(child);
  });

  it("restores only authentication, follows later parent changes and guards undo at every scope", async () => {
    const { host, client, wsId: workspaceId } = await startPoolFixture();
    const projectId = host.repo.workspace(workspaceId)!.projectId;
    const executor = "codex";
    const review = client.bindings.review!;
    const resolve = () => review({ action: "resolve", executor, workspaceId });
    const scopes = [
      { kind: "executor_default" },
      { kind: "project", projectId },
      { kind: "workspace", workspaceId },
    ] as const;
    const records = [];
    for (const scope of scopes) {
      const profile = await client.profiles.create({
        executor,
        name: scope.kind,
        mode: "managed",
        cloneBaseConfig: false,
      });
      records.push(
        await client.bindings.upsert({
          executor,
          scope,
          target: { kind: "isolated_profile", profileId: profile.id },
          customBinary: `/synthetic/${scope.kind}`,
          envOverrides: { HTTPS_PROXY: scope.kind, EXTRA: "preserve" },
        }),
      );
    }
    const [defaults, project, workspace] = records;
    await client.bindings.remove(project!.id, project!.updatedAt);
    expect((await resolve()).binding?.id).toBe(workspace!.id);
    const unbind = { action: "unbind" as const, id: workspace!.id, expectedRevision: workspace!.updatedAt };
    const preview = await review(unbind);
    expect(preview.inherited?.id).toBe(defaults!.id);
    expect(preview.fallbackBindings?.[0]?.binding?.id).toBe(defaults!.id);
    const restored = await review({ ...unbind, version: preview.version! });
    expect(restored.binding?.inheritAuth).toBe(true);
    expect((await resolve()).binding?.id).toBe(defaults!.id);
    const undo = await client.bindings.upsert({
      executor,
      scope: workspace!.scope,
      target: workspace!.target,
      expectedRevision: restored.binding!.updatedAt!,
    });
    expect(undo.envOverrides).toEqual(workspace!.envOverrides);
    expect(undo.customBinary).toBe(workspace!.customBinary);
    await client.bindings.remove(undo.id, undo.updatedAt);
    await expect(
      client.bindings.upsert({
        executor,
        scope: workspace!.scope,
        target: workspace!.target,
        expectedRevision: undo.updatedAt,
      }),
    ).rejects.toMatchObject({ status: 409 });
    const stale = await review({ action: "unbind", id: defaults!.id });
    await client.bindings.upsert({
      executor,
      scope: defaults!.scope,
      target: project!.target,
      expectedRevision: defaults!.updatedAt,
    });
    expect((await resolve()).binding?.target).toEqual(project!.target);
    await expect(review({ action: "unbind", id: defaults!.id, version: stale.version! })).rejects.toMatchObject({
      status: 409,
    });
    await client.bindings.remove(defaults!.id);
    for (const record of records) {
      const current = host.repo.executorBinding(record.id)!;
      expect(current).toMatchObject({
        inheritAuth: true,
        customBinary: record.customBinary,
        envOverrides: record.envOverrides,
        scope: record.scope,
      });
      const legacy = await client.bindings.upsert({
        executor,
        scope: record.scope,
        target: { kind: "native_default" },
        customBinary: record.customBinary,
      });
      expect(legacy).toEqual(current);
    }
    expect((await resolve()).binding).toBeNull();
  });

  it("keeps private native pins out of receipts, and refuses to claim a pending operation succeeded", async () => {
    const { client, host } = await startPoolFixture();
    const review = client.bindings.review!;
    const change = {
      action: "bind" as const,
      input: {
        executor: "codex",
        scope: { kind: "executor_default" as const },
        target: {
          kind: "native_account" as const,
          accountId: "private-native",
          organizationId: "private-org",
          workspaceAccountId: "private-workspace",
        },
      },
    };
    const id = "account-c-00000000-0000-4000-8000-000000000002";
    const request = { ...change, version: (await review(change)).version! };
    const applied = await review(request, undefined, id);
    expect(applied.binding?.target).toEqual(change.input.target);
    const receipt = host.repo.receipt(id)!;
    expect(JSON.stringify(receipt)).not.toContain("private-");
    await expect(client.bindings.recoverReview!(id, request)).resolves.toEqual(applied);
    host.repo.write(() =>
      host.repo.finishReceipt({
        ...receipt,
        status: "rejected",
        result: null,
        error: { code: "outcome_unknown", message: "Pending" },
      }),
    );
    await expect(client.bindings.recoverReview!(id, request)).rejects.toMatchObject({ commandId: id });
    await expect(review(request, undefined, id)).rejects.toMatchObject({ commandId: id });
    expect(host.repo.executorBindings()).toHaveLength(1);
  });

  it("requires a fresh removal review when a second client protects a pool or changes its impact", async () => {
    const { client, host, origin, wsId } = await startPoolFixture();
    const second = createHostClient({ baseUrl: origin, token: host.token });
    const review = client.bindings.review!;
    const input = { executor: "codex", name: "Shared", members: [{ target: { kind: "native_default" as const } }] };
    const pool = await client.pools.create(input);
    const change = { action: "removePool" as const, id: pool.id };
    const before = await review(change);
    const updated = await second.pools!.update(pool.id, {
      expectedRevision: pool.configRevision!,
      policy: { scope: { kind: "executor_default" }, allowUnknownQuota: false, paidFallbacks: [], contextTransfer: [] },
    });
    const cursor = host.repo.lastSeq();
    const current = await review(change);
    expect(current.version).not.toBe(before.version);
    expect(current.affectedBindings).toEqual([]);

    const direct = (id: string, query = "") =>
      fetch(origin + AccountVaultRoutes.pool(id) + query, {
        method: "DELETE",
        headers: { authorization: `Ramulus-Host ${host.token}` },
      });
    const blocked = newAccountCommandId();
    for (const query of ["", `?commandId=${blocked}&expectedRevision=${updated.configRevision}&reviewProtocol=1`]) {
      const response = await direct(pool.id, query);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "pool_changed" } });
    }
    expect(host.repo.receiptBinding(blocked)).toBeNull();
    expect(host.repo.receipt(blocked)).toBeNull();
    await expect(client.pools.remove(pool.id)).rejects.toMatchObject({ status: 409, code: "pool_changed" });
    await expect(review({ ...change, version: before.version! })).rejects.toMatchObject({
      status: 409,
      code: "command_conflict",
    });
    expect(host.accountPools.get(pool.id)).toEqual(updated);
    const poolEvents = () => host.repo.eventsSince(cursor).filter((event) => event.type === "pools.updated");
    expect(poolEvents()).toHaveLength(0);

    const binding = await second.bindings!.upsert({
      executor: "codex",
      scope: { kind: "workspace", workspaceId: wsId },
      target: { kind: "account_pool", poolId: pool.id },
    });
    await expect(review({ ...change, version: current.version! })).rejects.toMatchObject({
      status: 409,
      code: "command_conflict",
    });
    const refreshed = await review(change);
    expect(refreshed.affectedBindings).toEqual([binding.id]);
    expect(refreshed.affectedWorkspaces).toEqual([wsId]);
    expect(host.repo.executorBinding(binding.id)).toEqual(binding);
    expect(poolEvents()).toHaveLength(0);

    const id = newAccountCommandId();
    const commit = { ...change, version: refreshed.version! };
    const applied = await review(commit, undefined, id);
    expect(applied.status).toBe("applied");
    expect(host.accountPools.get(pool.id)).toBeNull();
    expect(host.repo.executorBinding(binding.id)).toBeNull();
    await expect(review(commit, undefined, id)).resolves.toEqual(applied);
    await expect(client.bindings.recoverReview!(id, commit)).resolves.toEqual(applied);
    expect(poolEvents()).toHaveLength(1);

    const plain = await client.pools.create(input);
    const removed = await direct(plain.id);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true });
    expect(host.accountPools.get(plain.id)).toBeNull();
  });

  it("commits the numbered pool, event, replay guard and receipt together across storage faults", async () => {
    const { host, origin } = await startPoolFixture();
    const { repo } = host;
    const id = newAccountCommandId();
    const body = JSON.stringify({
      executor: "codex",
      name: "Private pool",
      members: [{ target: { kind: "native_default" }, label: "Private member" }],
    });
    const send = () =>
      fetch(`${origin}${AccountVaultRoutes.pools}?commandId=${id}`, {
        method: "POST",
        headers: { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" },
        body,
      });
    const cursor = repo.lastSeq();
    const events = () => repo.eventsSince(cursor).filter((event) => event.type === "pools.updated");
    const published: string[] = [];
    cleanup.push(
      repo.subscribe((event) => {
        if (event.type === "pools.updated") published.push(repo.receipt(id)?.status ?? "missing");
      }),
    );
    for (const [point, failure] of [
      ["INSERT ON receipt_bindings", "IGNORE"],
      ["INSERT ON receipts", "IGNORE"],
      ["INSERT ON host_kv WHEN NEW.key GLOB 'receipt.poolCreate.*'", "ABORT, 'guard'"],
      ["INSERT ON host_kv WHEN NEW.key GLOB 'receipt.poolCreate.*'", "IGNORE"],
      ["INSERT ON account_pools", "IGNORE"],
      ["UPDATE ON receipts", "ABORT, 'completion'"],
      ["UPDATE ON receipts", "IGNORE"],
      ["INSERT ON events WHEN json_extract(NEW.data, '$.type') = 'pools.updated'", "ABORT, 'event'"],
    ]) {
      repo.db.exec(`CREATE TEMP TRIGGER fail_pool_create BEFORE ${point} BEGIN SELECT RAISE(${failure}); END;`);
      try {
        expect((await send()).status, point).toBe(500);
      } finally {
        repo.db.exec("DROP TRIGGER fail_pool_create");
      }
      expect(repo.receiptBinding(id)).toBeNull();
      expect(repo.receipt(id)).toBeNull();
      expect(repo.getKv(`receipt.poolCreate.${id}`)).toBeNull();
      expect(repo.accountPools()).toEqual([]);
      expect(events()).toEqual([]);
      expect(published).toEqual([]);
    }

    const responses = await Promise.all([send(), send()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 201]);
    const [pool] = repo.accountPools();
    expect(await Promise.all(responses.map((response) => response.json()))).toEqual([pool, pool]);
    expect(repo.receipt(id)?.result).toEqual({ poolId: pool!.id, revision: pool!.configRevision });
    expect(repo.accountPools()).toHaveLength(1);
    expect(events()).toHaveLength(1);
    expect(published).toEqual(["accepted"]);
  });

  it("keeps a pool creation ID spent across receipt pruning, authorization changes, removal and restart", async () => {
    const fixture = await startPoolFixture();
    const { host, origin, client } = fixture;
    const { repo } = host;
    const invitation = await client.deviceAccess!.invite({
      scope: "full",
      workspaceIds: [],
      capabilities: ["read", "admin"],
      lanOrigin: origin,
      relay: false,
    });
    const checked = await inspectHostInvitation(invitation, () => fetch);
    const pending = await prepareDeviceRedemption(checked, "Pool manager");
    const device = await redeemHostInvitation(checked.invitation, pending, () => fetch);
    const id = newAccountCommandId();
    const headers = {
      authorization: `Ramulus-Device ${device.token}`,
      "x-ramulus-host": device.hostId,
      "x-ramulus-epoch": device.dataEpoch,
      "content-type": "application/json",
    };
    const body = JSON.stringify({
      executor: "codex",
      name: "Private pool",
      members: [{ target: { kind: "native_default" }, label: "Private member" }],
    });
    const send = (base = origin, payload = body, as = headers) =>
      fetch(`${base}${AccountVaultRoutes.pools}?commandId=${id}`, { method: "POST", headers: as, body: payload });
    const stop = repo.subscribe((event) => {
      if (event.type === "pools.updated") host.devices.updateGrant(device.grant.id, { capabilities: ["read"] });
    });
    const denied = await send();
    stop();
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain("Private");
    expect((await send()).status).toBe(403);
    const [pool] = repo.accountPools();
    expect(repo.receiptBinding(id)?.authorityId).toBe(device.grant.id);
    expect(repo.receipt(id)).toMatchObject({ status: "accepted", result: { poolId: pool!.id } });
    host.devices.updateGrant(device.grant.id, { capabilities: ["read", "admin"] });
    expect(await (await send()).json()).toEqual(pool);

    // Exercise the production rowid cutoff with a small window and identical timestamps.
    const newer = newCommandId();
    repo.write(() => {
      repo.bindReceipt(newer, "local-operator", "synthetic", "command");
      repo.saveReceipt({ commandId: newer, status: "accepted", at: repo.receipt(id)!.at, result: null, error: null });
    });
    repo.pruneReceipts(1);
    expect(repo.receipt(newer)?.status).toBe("accepted");
    expect(repo.receipt(id)).toBeNull();
    expect(repo.receiptBinding(id)).toBeNull();
    const proof = repo.getKv(`receipt.poolCreate.${id}`);
    expect(proof).toMatch(/^[0-9a-f]{64}$/);
    const cursor = repo.lastSeq();
    for (const [response, code] of [
      [await send(), "outcome_unknown"],
      [await send(origin, `${body} `), "command_conflict"],
      [await send(origin, "{}"), "command_conflict"],
      [await send(origin, body, { ...headers, authorization: `Ramulus-Host ${host.token}` }), "command_conflict"],
    ] as const) {
      expect(response.status).toBe(409);
      const result = await response.json();
      expect(result).toMatchObject({ error: { code } });
      expect(JSON.stringify(result)).not.toContain("Private");
    }
    expect(repo.accountPools()).toEqual([pool]);
    expect(repo.eventsSince(cursor).filter((event) => event.type === "pools.updated")).toEqual([]);
    expect(repo.receipt(id)).toBeNull();
    expect(repo.receiptBinding(id)).toBeNull();
    await client.pools.remove(pool!.id);
    repo.pruneReceipts(0);
    await fixture.closeServer();
    await fixture.closeHost();

    const reopened = await startPoolFixture({ home: fixture.home });
    const replay = await send(reopened.origin);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: { code: "outcome_unknown" } });
    expect(reopened.host.repo.getKv(`receipt.poolCreate.${id}`)).toBe(proof);
    expect(reopened.host.repo.accountPools()).toEqual([]);
  });

  it("recovers dropped pool and binding responses by receipt without repeating a write", async () => {
    const fixture = await startPoolFixture();
    const { executors } = await fixture.client.snapshot();
    expect(executors.map((executor) => executor.id)).toContain("codex");
    for (const executor of executors) expect(executor.accountLifecycle?.poolCreateReceipt).toBe(true);
    const writes: { url: string; init: RequestInit | undefined }[] = [];
    const operator = createHostClient({
      baseUrl: fixture.origin,
      token: fixture.host.token,
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        if (init?.method === "POST" && response.ok) {
          writes.push({ url: String(url), init });
          await response.body?.cancel();
          throw new TypeError("Dropped response");
        }
        return response;
      },
    });
    const createId = newAccountCommandId();
    const input = {
      executor: "codex",
      name: "One",
      members: [{ target: { kind: "native_default" as const }, enabled: true, priority: 0 }],
    };
    const pool = await operator.pools!.create(input, createId);
    expect(new URL(writes[0]!.url).searchParams.get("commandId")).toBe(createId);
    await expect(fixture.client.pools.create(input, createId)).resolves.toEqual(pool);
    await expect(fixture.client.pools.create({ ...input, name: "Changed" }, createId)).rejects.toMatchObject({
      status: 409,
      code: "command_conflict",
    });
    expect(fixture.host.accountPools.list()).toEqual([pool]);
    const binding = await operator.bindings!.upsert({
      executor: "codex",
      target: { kind: "account_pool", poolId: pool.id },
      scope: { kind: "workspace", workspaceId: fixture.wsId },
      expectedRevision: null,
    });
    expect(writes).toHaveLength(2);
    const stale = await fixture.client.command("agent.create", {
      workspaceId: fixture.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Do not submit after changing the default",
      mentions: [],
      expectedDefault: { bindingId: null, updatedAt: null, targetRevision: null, sharedIdentity: null },
    });
    expect(stale.error?.code).toBe("account_changed");
    expect(fixture.adapter.sessions).toHaveLength(0);
    for (const { url, init } of writes) {
      const receipt = await fixture.client.getReceipt!(new URL(url).searchParams.get("commandId")!);
      expect(receipt?.status).toBe("accepted");
      expect(JSON.stringify(receipt)).not.toContain("One");
      expect((await fetch(url, init)).ok).toBe(true);
      expect((await fetch(url, { ...init, body: "{}" })).status).toBe(409);
    }
    expect(fixture.host.accountPools.list()).toHaveLength(1);
    expect(fixture.host.repo.executorBindings()).toEqual([binding]);
    await expect(
      fixture.client.bindings.upsert({
        executor: "codex",
        target: { kind: "native_default" },
        scope: binding.scope,
        expectedRevision: null,
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(fixture.client.bindings.remove(binding.id, binding.updatedAt - 1)).rejects.toMatchObject({
      status: 409,
    });
    await expect(fixture.client.pools.remove(pool.id)).rejects.toMatchObject({ status: 409 });
    await fixture.client.bindings.remove(binding.id, binding.updatedAt);
    await fixture.client.pools.remove(pool.id);
    expect(fixture.host.accountPools.list()).toHaveLength(0);
  });
  it("preserves references, consent and cooldowns in mixed pools across Host restart", async () => {
    const sharedHome = mkdtempSync(join(tmpdir(), "ramulus-pools-persist-"));
    cleanup.push(() => rm(sharedHome, { recursive: true, force: true, maxRetries: 5 }));

    const h1 = await startPoolFixture({ executor: "codex", home: sharedHome });
    const profA = await h1.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Work Codex A",
      cloneBaseConfig: false,
    });
    const profB = await h1.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Work Codex B",
      cloneBaseConfig: false,
    });
    const apiCred = await h1.client.vault.create({
      label: "OpenAI Fallback Key",
      kind: "api_key",
      provider: "openai",
      secrets: { apiKey: "sk-fallback-pool-key-123456" },
    });

    // Reject duplicate member target
    await expect(
      h1.client.pools.create({
        executor: "codex",
        name: "Dup Pool",
        strategy: "priority",
        members: [
          { target: { kind: "isolated_profile", profileId: profA.id }, enabled: true, priority: 0 },
          { target: { kind: "isolated_profile", profileId: profA.id }, enabled: true, priority: 1 },
        ],
      }),
    ).rejects.toThrow(/only appear once/i);

    const pool = await h1.client.pools.create({
      executor: "codex",
      name: "Primary Codex Pool",
      policy: h1.authorizeTeam([profA, profB]),
      strategy: "priority",
      members: [
        { target: { kind: "isolated_profile", profileId: profA.id }, enabled: true, priority: 0, label: "Account A" },
        { target: { kind: "isolated_profile", profileId: profB.id }, enabled: true, priority: 1, label: "Account B" },
        { target: { kind: "native_default" }, enabled: true, priority: 2, label: "Local Default" },
        { target: { kind: "host_credential", credentialId: apiCred.id }, enabled: true, priority: 3, label: "API Key" },
      ],
      autoSwitchOnRateLimit: true,
      autoSwitchOnAuthFailure: true,
      maxSwitchesPerTurn: 2,
    });
    expect(pool.members).toHaveLength(4);

    // Record a cooldown on member 0 and verify it persists across Host close + reopen
    const firstMemberId = pool.members[0]?.id;
    if (!firstMemberId) throw new Error("Expected member 0");
    h1.host.accountPools.recordFailure(pool.id, firstMemberId, {
      code: "rate_limited",
      retryAfterSec: 900,
      message: "429 quota exceeded",
    });

    await h1.closeServer();
    await h1.closeHost();

    // Restart Host on same dataDir
    const h2 = await startPoolFixture({ executor: "codex", home: sharedHome });
    const poolsAfterRestart = await h2.client.pools.list();
    expect(poolsAfterRestart).toHaveLength(1);
    const persisted = poolsAfterRestart[0];
    expect(persisted?.id).toBe(pool.id);
    expect(persisted?.health?.[firstMemberId]?.status).toBe("cooling_down");
    expect((persisted?.health?.[firstMemberId]?.cooldownUntil ?? 0) > Date.now()).toBe(true);

    // Clearing the wait is not evidence that the account has recovered.
    const cleared = await h2.client.pools.clearCooldown(pool.id, firstMemberId);
    expect(cleared.health?.[firstMemberId]).toMatchObject({
      status: "cooling_down",
      cooldownUntil: null,
      lastErrorCode: "recheck_pending",
      lastUsedAt: null,
    });
    expect(h2.host.accountPools.plan(cleared).eligible.some((c) => c.member.id === firstMemberId)).toBe(false);

    await expect(h2.client.profiles.remove(profB.id)).rejects.toMatchObject({
      status: 409,
      code: "account_referenced",
    });
    await expect(h2.client.vault.remove(apiCred.id, { force: true })).rejects.toMatchObject({
      status: 409,
      code: "account_referenced",
    });
    await expect(h2.client.pools.update(pool.id, { members: pool.members.slice(0, 1) })).rejects.toMatchObject({
      status: 409,
      code: "pool_changed",
    });
    expect((await h2.client.pools.list())[0]).toMatchObject({ members: pool.members, policy: pool.policy });
    const updated = await h2.client.pools.update(pool.id, {
      expectedRevision: pool.configRevision ?? null,
      members: pool.members.filter((member) => member.priority % 2 === 0),
      autoSwitchOnRateLimit: false,
      autoSwitchOnAuthFailure: false,
      policy: { scope: { kind: "executor_default" }, contextTransfer: [], paidFallbacks: [], allowUnknownQuota: false },
    });
    await expect(
      h2.client.pools.update(pool.id, { expectedRevision: pool.configRevision ?? null, name: "stale" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(updated.configRevision).not.toBe(pool.configRevision);
    await h2.client.profiles.remove(profB.id);
    await h2.client.vault.remove(apiCred.id);
    expect((await h2.client.pools.list())[0]?.members.map((member) => member.target.kind)).toEqual([
      "isolated_profile",
      "native_default",
    ]);
  });

  it("preserves sticky lease across turns, handles zero-side-effect 429 retry, and ignores overloaded 503", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const profA = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Codex A",
      cloneBaseConfig: false,
    });
    const profB = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Codex B",
      cloneBaseConfig: false,
    });
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Sticky Pool",
      policy: h.authorizeTeam([profA, profB]),
      autoSwitchOnRateLimit: true,
      strategy: "priority",
      members: [
        { target: { kind: "isolated_profile", profileId: profA.id }, enabled: true, priority: 0, label: "Codex A" },
        { target: { kind: "isolated_profile", profileId: profB.id }, enabled: true, priority: 1, label: "Codex B" },
      ],
    });
    await h.bindDefaultPool(pool.id);

    // Turn 1 pins sticky lease to Codex A
    const created = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Hello first turn",
      mentions: [],
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const agentId = created.result?.agentId;
    if (!agentId) throw new Error("Missing agentId");
    const s1 = await h.adapter.waitForSend(1, 1);
    expect(s1.options.env?.CODEX_HOME).toBe(profA.directory);
    finishTurn(s1, "Done on A");
    await waitUntil(() => h.host.repo.agent(agentId)?.state === "idle", 4000, "turn 1 idle");
    expect(h.host.repo.agent(agentId)?.poolLease?.label).toBe("Codex A");

    // Turn 2 hits overloaded (503) -> must NOT failover or cool down Codex A
    await h.client.command("agent.send", {
      agentId,
      text: "Check overloaded handling",
      mentions: [],
      mode: "queue",
    });
    await h.adapter.waitForSend(1, 2);
    s1.emit({ type: "error", code: "overloaded", message: "503 Service overloaded", retryable: true });
    await waitUntil(() => h.host.repo.agent(agentId)?.state === "failed", 4000, "503 failed");
    expect(h.adapter.sessions).toHaveLength(1);
    const poolAfter503 = h.host.accountPools.get(pool.id);
    const memberAId = pool.members[0]?.id ?? "";
    expect(poolAfter503?.health?.[memberAId]?.status ?? "healthy").toBe("healthy");

    // Turn 3 hits zero-side-effect rate_limited -> transparently switches to Codex B & retries same turn
    await h.client.command("agent.send", {
      agentId,
      text: "Trigger clean rate limit retry",
      mentions: [],
      mode: "queue",
    });
    const s1Retry = await h.adapter.waitForSend(2, 1);
    expect(s1Retry.options.env?.CODEX_HOME).toBe(profA.directory);
    s1Retry.emit({
      type: "error",
      code: "rate_limited",
      message: "429 Account rate limit exceeded",
      retryable: true,
      retryAfterSec: 300,
    });

    const s2 = await h.adapter.waitForSend(3, 1);
    expect(s2.options.env?.CODEX_HOME).toBe(profB.directory);
    expect(s2.sent[0]?.text).toContain("Trigger clean rate limit retry");
    finishTurn(s2, "Succeeded seamlessly on B");
    await waitUntil(() => h.host.repo.agent(agentId)?.state === "idle", 4000, "turn 3 idle on B");

    const updatedAgent = h.host.repo.agent(agentId);
    expect(updatedAgent?.poolLease?.label).toBe("Codex B");
    expect(updatedAgent?.poolLease?.switchCount).toBe(1);
    const poolAfter429 = h.host.accountPools.get(pool.id);
    expect(poolAfter429?.health?.[memberAId]?.status).toBe("cooling_down");

    expect(h.host.repo.latestTurn(agentId)?.accountAttempts).toMatchObject([
      { memberId: memberAId, outcome: "failed", reason: "rate_limited" },
      { reference: profB.id, outcome: "completed", billing: "subscription" },
    ]);
  });

  it.each([true, false])(
    "only continues a mid-turn 429 when tool results are settled (settled=%s)",
    async (settled) => {
      const h = await startPoolFixture({ executor: "codex" });
      const effectPath = join(h.home, "config.ts");
      const editRequest = settled
        ? `Refactor config and run tests. ${"x".repeat(26_001)} Do not edit the file a second time.`
        : "Refactor config and run tests";
      const start = h.adapter.start.bind(h.adapter);
      h.adapter.start = async (options) => {
        const session = await start(options);
        const send = session.send.bind(session);
        session.send = async (input) => {
          if (input.text === editRequest) appendFileSync(effectPath, "edited\n");
          await send(input);
        };
        return session;
      };
      const profA = await h.client.profiles.create({
        executor: "codex",
        mode: "managed",
        name: "Account Alpha",
        cloneBaseConfig: false,
      });
      const profB = await h.client.profiles.create({
        executor: "codex",
        mode: "managed",
        name: "Account Beta",
        cloneBaseConfig: false,
      });
      const pool = await h.client.pools.create({
        executor: "codex",
        name: "Mid-Turn Pool",
        policy: h.authorizeTeam([profA, profB]),
        autoSwitchOnRateLimit: true,
        strategy: "priority",
        members: [
          {
            target: { kind: "isolated_profile", profileId: profA.id },
            enabled: true,
            priority: 0,
            label: "Account Alpha",
          },
          {
            target: { kind: "isolated_profile", profileId: profB.id },
            enabled: true,
            priority: 1,
            label: "Account Beta",
          },
        ],
      });
      await h.bindDefaultPool(pool.id);

      const created = await h.client.command("agent.create", {
        workspaceId: h.wsId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: editRequest,
        mentions: [],
      });
      expect(created.status, created.error?.message).toBe("accepted");
      const agentId = created.result?.agentId ?? "";
      const s1 = await h.adapter.waitForSend(1, 1);

      s1.emit({
        type: "tool.started",
        callId: "call-edit-1",
        toolKind: "edit",
        title: "Edit src/config.ts",
        input: { path: "src/config.ts" },
        locations: [{ path: "src/config.ts", line: 10 }],
      });
      if (settled)
        s1.emit({
          type: "tool.done",
          callId: "call-edit-1",
          status: "completed",
          output: "Updated src/config.ts successfully",
          exitCode: 0,
          diffs: null,
        });
      if (settled)
        s1.emit({ type: "text.delta", key: "m-partial", delta: "I updated src/config.ts; now running tests..." });
      s1.emit({
        type: "error",
        code: "rate_limited",
        message: "429 Account quota reached mid-turn",
        retryable: true,
        retryAfterSec: 600,
      });

      if (!settled) {
        await waitUntil(() => h.host.repo.agent(agentId)?.state === "unknown", 4000, "unsettled tool paused");
        expect(readFileSync(effectPath, "utf8")).toBe("edited\n");
        expect(h.adapter.sessions).toHaveLength(1);
        expect(s1.sent).toHaveLength(1);
        expect(h.host.repo.agent(agentId)?.poolLease?.label).toBe("Account Alpha");
        return;
      }
      const s2 = await h.adapter.waitForSend(2, 1);
      expect(s2.options.env?.CODEX_HOME).toBe(profB.directory);
      const continuationPrompt = s2.sent[0]?.text ?? "";
      expect(continuationPrompt).toContain("src/config.ts");
      expect(continuationPrompt).toContain("Continue the interrupted task");
      expect(continuationPrompt.split(editRequest)).toHaveLength(2);
      finishTurn(s2, "Tests passed after continuation on Beta!");

      await waitUntil(() => h.host.repo.agent(agentId)?.state === "idle", 4000, "continuation turn completed");
      expect(readFileSync(effectPath, "utf8")).toBe("edited\n");
      const sends = h.adapter.sessions.flatMap((session) => session.sent);
      expect(sends.filter((input) => input.text === editRequest)).toHaveLength(1);
      const items = h.host.repo.items(agentId);
      expect(items.filter((item) => item.kind === "tool_call" && item.title === "Edit src/config.ts")).toMatchObject([
        { status: "completed" },
      ]);
      expect(items.some((i) => i.kind === "carried_context" && i.deliveryStatus === "injected")).toBe(true);
      expect(h.host.repo.agent(agentId)?.poolLease?.label).toBe("Account Beta");
    },
    15_000,
  );

  it("switches to heterogeneous API key on auth_required, respects circuit breaker & pending approval, and reports exhaustion recovery time", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const profA = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Expired OAuth",
      cloneBaseConfig: false,
    });
    const apiCred = await h.client.vault.create({
      label: "Backup API Key",
      kind: "api_key",
      provider: "openai",
      secrets: { apiKey: "sk-backup-key-99999" },
    });
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Auth + Fallback Pool",
      policy: h.authorizeTeam([profA], apiCred),
      autoSwitchOnAuthFailure: true,
      autoSwitchOnRateLimit: true,
      strategy: "priority",
      members: [
        {
          target: { kind: "isolated_profile", profileId: profA.id },
          enabled: true,
          priority: 0,
          label: "Expired OAuth",
        },
        {
          target: { kind: "host_credential", credentialId: apiCred.id },
          enabled: true,
          priority: 1,
          label: "Backup API Key",
        },
      ],
      maxSwitchesPerTurn: 1,
    });

    const created = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      authBindingOverride: { kind: "account_pool", poolId: pool.id },
      parentId: null,
      text: "Run with fallback",
      mentions: [],
    });
    const agentId = created.result?.agentId ?? "";
    const s1 = await h.adapter.waitForSend(1, 1);
    expect(s1.options.env?.CODEX_HOME).toBe(profA.directory);

    // auth_required marks member A invalid and fails over to API key member B
    s1.emit({ type: "error", code: "auth_required", message: "401 Unauthorized token revoked", retryable: false });
    const s2 = await h.adapter.waitForSend(2, 1);
    expect(s2.options.env?.OPENAI_API_KEY).toBe("sk-backup-key-99999");

    const memberAId = pool.members[0]?.id ?? "";
    const memberBId = pool.members[1]?.id ?? "";
    expect(h.host.accountPools.get(pool.id)?.health?.[memberAId]?.status).toBe("invalid");

    // Now member B also hits 429 -> maxSwitchesPerTurn=1 AND pool exhausted -> stops cleanly & reports recovery time
    s2.emit({
      type: "error",
      code: "rate_limited",
      message: "429 Limit reached on API key",
      retryable: true,
      retryAfterSec: 420,
    });
    await waitUntil(() => h.host.repo.agent(agentId)?.state === "failed", 4000, "exhausted turn failed");
    expect(h.host.repo.turns(agentId).at(-1)?.accountAttempts).toMatchObject([
      { outcome: "failed", reason: "auth_required" },
      { outcome: "failed", reason: "rate_limited" },
    ]);
    const errItem = h.host.repo.items(agentId).findLast((i) => i.kind === "error");
    expect(errItem?.kind).toBe("error");

    // Next turn while all members are cooling down / invalid fails fast with earliest recovery message
    await h.client.command("agent.send", {
      agentId,
      text: "Try while all cooling down",
      mentions: [],
      mode: "queue",
    });
    await waitUntil(
      () => {
        const realTurns = h.host.repo.turns(agentId).filter((t) => t.index > 0);
        return realTurns.length >= 2 && realTurns.at(-1)?.status === "failed";
      },
      4000,
      "fast exhaustion",
    );
    const turn2 = h.host.repo
      .turns(agentId)
      .filter((t) => t.index > 0)
      .sort((a, b) => a.index - b.index)
      .at(-1);
    const exhaustedErr = h.host.repo.items(agentId).find((i) => i.turnId === turn2?.id && i.kind === "error");
    expect(exhaustedErr?.kind === "error" && exhaustedErr.message).toContain("All accounts in pool");
    expect(exhaustedErr?.kind === "error" && exhaustedErr.message).toContain("Backup API Key");

    // Verify pending human approval suppresses failover
    await expect(h.client.pools.clearCooldown(pool.id, memberAId)).rejects.toThrow(/login/i);
    h.host.accountPools.recordSuccess(pool.id, memberAId);
    await h.client.pools.clearCooldown(pool.id, memberBId);
    const created2 = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      authBindingOverride: { kind: "account_pool", poolId: pool.id },
      parentId: null,
      text: "Wait for permission",
      mentions: [],
    });
    const agentId2 = created2.result?.agentId ?? "";
    const s3 = await h.adapter.waitForSend(3, 1);
    s3.emit({
      type: "permission.requested",
      requestId: "req-1",
      toolCallId: null,
      title: "Run Bash command",
      detail: "echo hi",
      options: [
        { id: "allow", label: "Allow", kind: "allow_once" },
        { id: "deny", label: "Deny", kind: "reject_once" },
      ],
    });
    await waitUntil(() => h.host.repo.agent(agentId2)?.state === "waiting", 4000, "waiting for approval");
    const countBefore = h.adapter.sessions.length;
    const itemCount = h.host.repo.items(agentId2).length;
    s3.emit({
      type: "error",
      code: "rate_limited",
      message: "429 account limit during pending approval",
      retryable: true,
    });
    await waitUntil(() => h.host.repo.items(agentId2).length > itemCount);
    expect(h.host.repo.agent(agentId2)).toMatchObject({ state: "waiting", attention: "approval" });
    const prompt = () =>
      h.host.repo.items(agentId2).find((item) => item.kind === "permission_request" && item.requestId === "req-1");
    expect(prompt()).toMatchObject({ status: "pending" });
    expect(s3.answers).toEqual([]);
    const answer = () => h.host.runtime.answer(agentId2, "req-1", { kind: "permission", optionId: "deny" });
    await answer();
    await expect(answer()).rejects.toMatchObject({ code: "request_closed" });
    expect(s3.answers).toEqual([{ requestId: "req-1", answer: { kind: "permission", optionId: "deny" } }]);
    expect(prompt()).toMatchObject({ status: "answered", decisionId: "deny" });
    expect(h.host.repo.agent(agentId2)?.state).toBe("failed");
    expect(h.adapter.sessions).toHaveLength(countBefore);
  });

  it("supports manual agent.switchAccount A->B->A restoring prior authTargetKey nativeId and spreads child agents across round_robin pool", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const profA = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Member A",
      cloneBaseConfig: false,
    });
    const profB = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Member B",
      cloneBaseConfig: false,
    });
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "RR Pool",
      policy: h.authorizeTeam([profA, profB]),
      strategy: "round_robin",
      members: [
        { target: { kind: "isolated_profile", profileId: profA.id }, enabled: true, priority: 0, label: "Member A" },
        { target: { kind: "isolated_profile", profileId: profB.id }, enabled: true, priority: 1, label: "Member B" },
      ],
    });
    const memberAId = pool.members[0]?.id ?? "";
    const memberBId = pool.members[1]?.id ?? "";

    // Parent pinned to Member A
    const parentRes = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      authBindingOverride: { kind: "account_pool", poolId: pool.id },
      parentId: null,
      text: "Parent turn 1",
      mentions: [],
    });
    const parentId = parentRes.result?.agentId ?? "";
    const sParent1 = await h.adapter.waitForSend(1, 1);
    const nativeIdA = sParent1.nativeRef()?.nativeId;
    expect(nativeIdA).toBeTruthy();
    finishTurn(sParent1, "Parent done on A");
    await waitUntil(() => h.host.repo.agent(parentId)?.state === "idle", 4000, "parent idle");
    expect(h.host.repo.agent(parentId)?.poolLease?.memberId).toBe(memberAId);

    // Child subagent inherits account_pool binding WITHOUT parent's poolLease, so round_robin picks Member B
    const childRes = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId,
      text: "Child turn 1",
      mentions: [],
    });
    const childId = childRes.result?.agentId ?? "";
    const sChild = await h.adapter.waitForSend(2, 1);
    expect(sChild.options.env?.CODEX_HOME).toBe(profB.directory);
    finishTurn(sChild, "Child done on B");
    await waitUntil(() => h.host.repo.agent(childId)?.state === "idle", 4000, "child idle");
    expect(h.host.repo.agent(childId)?.poolLease?.memberId).toBe(memberBId);

    const inspection = await h.client.agentIdentity!(parentId, { memberId: memberBId });
    expect(inspection.current).toMatchObject({ kind: "account_pool", source: "session", selectedMemberId: memberAId });
    expect(inspection.proposed.selectedMemberId).toBe(memberBId);
    expect(inspection.lease?.memberId).toBe(memberAId);
    expect(JSON.stringify(inspection)).not.toContain(profB.directory);
    expect(h.host.repo.agent(parentId)?.poolLease?.memberId).toBe(memberAId);
    // Manual switch parent A -> B -> send turn -> switch back B -> A -> resumes nativeIdA
    await h.client.command("agent.switchAccount", {
      agentId: parentId,
      expectedConfig: inspection.version,
      poolId: pool.id,
      memberId: memberBId,
    });
    expect(h.host.repo.agent(parentId)?.poolLease?.memberId).toBe(memberBId);
    const stale = await h.client.command("agent.switchAccount", {
      agentId: parentId,
      poolId: pool.id,
      memberId: memberAId,
      expectedConfig: inspection.version,
    });
    expect(stale.error?.code).toBe("command_conflict");
    expect(h.host.repo.agent(parentId)?.poolLease?.memberId).toBe(memberBId);

    await reviewedSend(h.client, parentId, "Parent turn 2 on B");
    const sParentOnB = await h.adapter.waitForSend(3, 1);
    expect(sParentOnB.options.env?.CODEX_HOME).toBe(profB.directory);
    finishTurn(sParentOnB, "Done on B");
    await waitUntil(() => h.host.repo.agent(parentId)?.state === "idle", 4000, "parent idle on B");

    const swBack = await h.client.command("agent.switchAccount", {
      agentId: parentId,
      poolId: pool.id,
      memberId: memberAId,
    });
    expect(swBack.result?.mode).toBe("resume_delta");

    await reviewedSend(h.client, parentId, "Parent turn 3 back on A");
    const sParentBackA = await h.adapter.waitForSend(4, 1);
    expect(sParentBackA.options.env?.CODEX_HOME).toBe(profA.directory);
    expect(sParentBackA.resumedFrom?.nativeId).toBe(nativeIdA);
    finishTurn(sParentBackA, "Resumed native A!");
    await waitUntil(() => h.host.repo.agent(parentId)?.state === "idle", 4000, "parent idle back on A");

    // Reusing the row ID for a different account must not carry over a lease or a cooldown.
    const priorLease = h.host.repo.agent(parentId)?.poolLease;
    expect(activeLibraryProfile(h.host.repo, h.host.repo.agent(parentId)!)).toBe(profA.id);
    h.host.accountPools.recordFailure(pool.id, memberAId, { code: "rate_limited" });
    h.host.accountPools.update(pool.id, {
      expectedRevision: pool.configRevision ?? null,
      policy: h.authorizeTeam([profB]),
      members: [
        { id: memberAId, target: { kind: "isolated_profile", profileId: profB.id }, enabled: true, priority: 0 },
      ],
    });
    expect(h.host.accountPools.get(pool.id)?.health?.[memberAId]).toBeUndefined();
    expect(h.host.accountPools.selectMember(pool.id, { currentLease: priorLease })).toMatchObject({
      kind: "exhausted",
      reasons: ["changed"],
    });
    expect(h.host.accountPools.selectMember(pool.id)).toMatchObject({
      kind: "selected",
      sticky: false,
      targetKey: `profile:${profB.id}`,
    });
    expect(activeLibraryProfile(h.host.repo, h.host.repo.agent(parentId)!)).toBeUndefined();
    const next = await h.client.agentIdentity!(parentId, { memberId: memberAId });
    const swapped = await h.client.command("agent.switchAccount", {
      agentId: parentId,
      memberId: memberAId,
      expectedConfig: next.version,
    });
    expect(swapped.error?.code).toBe("invalid_state");
    expect(h.host.repo.agent(parentId)?.poolLease).toEqual(priorLease);
    expect(activeLibraryProfile(h.host.repo, h.host.repo.agent(parentId)!)).toBeUndefined();
  });

  it.each([
    ["codex", "workspace"],
    ["claude", "workspace"],
    ["claude", "explicit"],
    ["claude", "pool"],
  ] as const)(
    "attributes passive %s usage to the dispatched %s revision across login changes",
    async (executor, mode) => {
      const { client, host, wsId, adapter, authorizeTeam } = await startPoolFixture({ executor });
      const make = (name: string) =>
        client.profiles.create({ executor, name, mode: "managed", cloneBaseConfig: false });
      const a = await make("A");
      const b = await make("B");
      const c = await make("C");
      const d = await make("D");
      const e = await make("E");
      const profiles = [a, b, c, d, e];
      authorizeTeam(profiles);
      const target = (p: AgentProfile) => ({ kind: "isolated_profile" as const, profileId: p.id });
      const projectId = host.repo.workspace(wsId)!.projectId;
      await client.bindings.upsert({ executor, scope: { kind: "executor_default" }, target: target(a) });
      await waitUntil(() => host.executors.info(executor)?.readiness.status === "ready");
      await client.bindings.upsert({ executor, scope: { kind: "project", projectId }, target: target(b) });
      const scope = { kind: "workspace", workspaceId: wsId } as const;
      const workspace = await client.bindings.upsert({ executor, scope, target: target(c) });
      const pool = await client.pools.create({ executor, name: "Pool", members: [{ target: target(e) }] });
      const owner = mode === "workspace" ? c : mode === "explicit" ? d : e;
      const read = () => host.repo.agentProfile(owner.id)!;
      const others = () => profiles.filter((p) => p !== owner).map((p) => host.repo.agentProfile(p.id));
      const before = others();
      const created = await client.command("agent.create", {
        workspaceId: wsId,
        executor,
        model: executor === "claude" ? "claude-opus-4" : null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Task",
        mentions: [],
        ...(mode === "pool"
          ? { authBindingOverride: { kind: "account_pool" as const, poolId: pool.id } }
          : mode === "explicit"
            ? { authBindingOverride: target(d) }
            : {}),
      });
      expect(created.status).toBe("accepted");
      const agentId = created.result!.agentId!;
      const session = await adapter.waitForSend(1, 1);
      const envVar = executor === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
      expect(session.options.env?.[envVar]).toBe(owner.directory);
      expect(host.repo.latestTurn(agentId)?.accountAttempts?.at(-1)).toMatchObject({
        reference: owner.id,
        revision: owner.configRevision,
        memberId: mode === "pool" ? pool.members[0]!.id : null,
      });
      if (mode === "workspace") {
        await client.bindings.upsert({ executor, scope, target: target(d), expectedRevision: workspace.updatedAt });
      }
      const original = read().lastAccountSummary!;
      const limits = () => read().lastAccountSummary!.rateLimits!;
      const notice = {
        type: "status.notice",
        level: "warning",
        message: "Usage notice",
        code: "rate_limited",
      } as const;
      session.emit({ ...notice, rateLimitStatus: "allowed_warning", usedPercent: 85 });
      await waitUntil(() => limits().windows[0]?.usedPercent === 85);
      expect(limits().windows[0]?.aside).toBe(true);
      expect(quotaHeadroom(limits(), Date.now(), "claude-opus-4").exhausted).toBe(false);
      expect(others()).toEqual(before);
      session.emit({ ...notice, rateLimitStatus: "rejected", rateLimitType: "seven_day_opus" });
      session.emit({ ...notice, rateLimitStatus: "allowed_warning", rateLimitType: "seven_day_opus", usedPercent: 90 });
      await waitUntil(() => limits().windows[0]?.usedPercent === 100);
      expect(quotaHeadroom(limits(), Date.now(), "claude-opus-4").exhausted).toBe(true);
      expect(quotaHeadroom(limits(), Date.now(), "claude-sonnet-4").exhausted).toBe(false);
      expect(read().lastAccountSummary?.status).toBe("active");
      expect(others()).toEqual(before);

      adapter.auth = {
        canVerifyProfileIdentity: true,
        probeProfile: async () => ({ state: "authenticated", account: { ...original, id: "replacement" } }),
      };
      await client.profiles.probe(owner.id);
      expect(read().loginUnconfirmed).toBe(true);
      await client.profiles.probe(owner.id);
      const replacement = read();
      expect(replacement.loginUnconfirmed).toBeFalsy();
      expect(replacement.configRevision).not.toBe(owner.configRevision);
      const currentPool = host.repo.accountPool(pool.id);
      session.emit({ ...notice, rateLimitStatus: "rejected" });
      session.emit({ ...notice, rateLimitStatus: "allowed_warning", usedPercent: 97 });
      finishTurn(session, "done");
      await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
      expect(read()).toEqual(replacement);
      expect(host.repo.accountPool(pool.id)).toEqual(currentPool);
      expect(others()).toEqual(before);
    },
  );

  it("writes back passive Claude rate_limit_event notices to profile quota summary and enforces Ramulus-Agent 403 / human_only boundaries", async () => {
    const h = await startPoolFixture({ executor: "claude" });
    const prof = await h.client.profiles.create({
      executor: "claude",
      mode: "managed",
      name: "Claude Main",
      cloneBaseConfig: false,
    });
    const pool = await h.client.pools.create({
      executor: "claude",
      name: "Claude Pool",
      policy: h.authorizeTeam([prof]),
      strategy: "priority",
      members: [
        { target: { kind: "isolated_profile", profileId: prof.id }, enabled: true, priority: 0, label: "Claude Main" },
      ],
    });
    await h.bindDefaultPool(pool.id);

    const created = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "claude",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Run Claude turn",
      mentions: [],
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const agentId = created.result?.agentId ?? "";
    const s1 = await h.adapter.waitForSend(1, 1);
    s1.emit({
      type: "status.notice",
      level: "warning",
      message: "Approaching 5-hour Claude usage cap",
      code: "rate_limited",
      rateLimitStatus: "allowed_warning",
      rateLimitType: "five_hour",
      usedPercent: 85,
    });
    await waitUntil(
      () => h.host.repo.agentProfile(prof.id)?.lastAccountSummary?.rateLimits?.windows[0]?.usedPercent === 85,
    );
    const warned = h.host.repo.agentProfile(prof.id)?.lastAccountSummary;
    expect(warned?.status).toBe("active");
    expect(warned?.rateLimits?.ordinaryUsageAllowed).toBe(true);
    s1.emit({
      type: "status.notice",
      level: "warning",
      message: "Limit reached",
      code: "rate_limited",
      rateLimitStatus: "rejected",
      rateLimitType: "five_hour",
      retryDelayMs: 120_000,
    });
    finishTurn(s1, "Completed with passive rate notice");
    await waitUntil(() => h.host.repo.agent(agentId)?.state === "idle", 4000, "claude idle");

    const updatedProf = h.host.repo.agentProfile(prof.id);
    expect(updatedProf?.lastAccountSummary?.rateLimits?.windows?.[0]?.usedPercent).toBe(100);
    expect((updatedProf?.lastAccountSummary?.rateLimits?.windows?.[0]?.resetsAt ?? 0) > Date.now()).toBe(true);

    // Agent-scoped token security boundaries: 403 on /api/account-pools*, human_only on agent.switchAccount, scrubbed snapshot
    const agentToken = h.host.agentAccess.issueSessionToken(agentId);
    const agentHeaders = {
      authorization: `Ramulus-Agent ${agentToken}`,
      "content-type": "application/json",
    };
    const poolsResp = await fetch(h.origin + AccountVaultRoutes.pools, { headers: agentHeaders });
    await poolsResp.body?.cancel();
    expect(poolsResp.status).toBe(403);

    const switchResp = await fetch(h.origin + Routes.commands, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        type: "agent.switchAccount",
        commandId: "cmd-agent-switch-denied",
        agentId,
        poolId: pool.id,
        memberId: pool.members[0]?.id,
      }),
    });
    await switchResp.body?.cancel();
    expect(switchResp.status).toBe(403);

    const snapResp = await fetch(h.origin + Routes.snapshot, { headers: agentHeaders });
    expect(snapResp.status).toBe(200);
    const snapJson = (await snapResp.json()) as { accountPools?: unknown[] };
    expect(snapJson.accountPools ?? []).toEqual([]);
    const readAsAgent = async (path: string) => {
      const r = await fetch(h.origin + path, { headers: agentHeaders });
      expect(r.status).toBe(200);
      return r.text();
    };
    expect(h.host.repo.agent(agentId)?.poolLease?.poolId).toBe(pool.id);
    for (const payload of [
      JSON.stringify(snapJson),
      await readAsAgent(`/api/agents/${agentId}`),
      await readAsAgent(`/api/agents/${agentId}/conversation?includeAgent=1`),
      await readAsAgent(`/api/agents/${agentId}/conversation?compact=1&limit=2&maxBytes=32768`),
    ]) {
      expect(payload).toContain(agentId);
      expect(payload).not.toContain(pool.id);
      expect(payload).not.toContain(prof.id);
    }
    const before = h.host.repo.lastSeq();
    await h.client.command("agent.rename", { agentId, title: "replayed rename" });
    const stream = new AbortController();
    const events = await fetch(`${h.origin}${Routes.events}?since=${before}`, {
      headers: agentHeaders,
      signal: AbortSignal.any([stream.signal, AbortSignal.timeout(5000)]),
    });
    expect(events.status).toBe(200);
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      let received = "";
      for (const title of ["replayed rename", "live rename"]) {
        if (title === "live rename") await h.client.command("agent.rename", { agentId, title });
        while (!received.includes(title)) {
          const item = await reader.read();
          if (item.done) break;
          received += item.value;
        }
        expect(received).toContain(title);
        expect(received).not.toContain(pool.id);
        expect(received).not.toContain(prof.id);
      }
    } finally {
      await reader.cancel();
      stream.abort();
    }
    expect((await h.client.snapshot()).agents.find((a) => a.id === agentId)?.poolLease?.poolId).toBe(pool.id);
  });

  it("never resolves native launch options for an exhausted pool, including discovery outside a turn", async () => {
    const h = await startPoolFixture();
    const profile = await h.client.profiles.create({
      executor: "codex",
      name: "Required login",
      mode: "managed",
      cloneBaseConfig: false,
    });
    h.authorizeTeam([profile]);
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Required pool",
      members: [{ target: { kind: "isolated_profile", profileId: profile.id } }],
    });
    await h.bindDefaultPool(pool.id);
    const resolve = () => h.host.authResolver.resolveForTarget({ executor: "codex", workspaceId: h.wsId }, null);
    const id = pool.members[0]!.id;
    const create = () =>
      h.client.command("agent.create", {
        workspaceId: h.wsId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        authBindingOverride: { kind: "account_pool", poolId: pool.id },
        parentId: null,
        text: "Check availability",
        mentions: [],
      });
    expect(resolve().resolvedPoolMemberId).toBe(id);
    h.host.accountPools.recordFailure(pool.id, id, { code: "auth_required" });
    const noTime = await create();
    expect(noTime.status).toBe("rejected");
    expect(noTime.result).not.toHaveProperty("earliestRecoveryAt");
    expect(resolve).toThrow(expect.objectContaining({ code: "auth_required" }));
    expect(() => h.host.authResolver.resolveForProbe("codex")).toThrow(
      expect.objectContaining({ code: "auth_required" }),
    );
    expect(() => h.host.accountPools.clearCooldown(pool.id, id)).toThrow(/login/);
    h.host.accountPools.recordSuccess(pool.id, id);
    h.host.accountPools.recordFailure(pool.id, id, { code: "rate_limited", retryAfterSec: 90 });
    expect(resolve).toThrow(expect.objectContaining({ code: "rate_limited" }));
    const exhausted = await create();
    const cooldown = h.host.accountPools.get(pool.id)?.health?.[id]?.cooldownUntil;
    expect(cooldown).toBeGreaterThan(Date.now());
    expect(exhausted).toMatchObject({
      status: "rejected",
      error: { code: "executor_not_ready" },
      result: { poolId: pool.id, earliestMemberId: id, earliestRecoveryAt: String(cooldown), reasons: "cooling_down" },
    });
    expect(h.adapter.sessions).toHaveLength(0);
    h.host.accountPools.clearCooldown(pool.id, id);
    expect(resolve).toThrow(expect.objectContaining({ code: "rate_limited" }));
    expect(() => h.host.authResolver.resolveForProbe("codex")).toThrow(
      expect.objectContaining({ code: "rate_limited" }),
    );
    const pending = await create();
    expect(pending).toMatchObject({
      status: "rejected",
      error: { code: "executor_not_ready" },
      result: { poolId: pool.id, reasons: "cooling_down" },
    });
    expect(pending.result).not.toHaveProperty("earliestRecoveryAt");
    expect(h.adapter.sessions).toHaveLength(0);
    expect(() => h.host.accountPools.clearCooldown(pool.id, id)).toThrow(
      expect.objectContaining({ code: "recheck_required" }),
    );
    h.host.accountPools.recordSuccess(pool.id, id);
    expect(resolve().resolvedPoolMemberId).toBe(id);

    const current = h.host.repo.agentProfile(profile.id)!;
    const account = current.lastAccountSummary!;
    const limits = account.rateLimits!;
    h.host.repo.write(() =>
      h.host.repo.saveAgentProfile({
        ...current,
        lastAccountSummary: {
          ...account,
          rateLimits: { ...limits, windows: limits.windows.map((w) => ({ ...w, usedPercent: 100, resetsAt: null })) },
        },
      }),
    );
    expect(resolve).toThrow(expect.objectContaining({ code: "rate_limited" }));
    expect(h.adapter.sessions).toHaveLength(0);
  });

  it("discards obsolete pool probes across replacement, cancellation and a newer access failure", async () => {
    const h = await startPoolFixture();
    const adapter = h.host.executors.adapter("codex")!;
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let count = 0;
    Object.assign(adapter, {
      auth: {
        ...adapter.auth,
        probeProfile: async () => {
          const index = ++count;
          if (index === 1) await first;
          return index === 1
            ? { state: "unauthenticated", account: null }
            : {
                state: "authenticated",
                account: {
                  id: "fixture-codex",
                  provider: "openai",
                  source: "native_store",
                  authKind: "subscription_oauth",
                  status: "active",
                  stableIdentity: true,
                  isActive: true,
                  email: null,
                  displayName: null,
                  orgOrWorkspace: null,
                  plan: null,
                  endpoint: null,
                  expiresAt: null,
                  rateLimits: null,
                },
              };
        },
      },
    });
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Changing",
      members: [{ target: { kind: "native_default" } }],
    });
    const { accountPools } = h.host;
    const id = pool.members[0]!.id;
    const pending = accountPools.probeAll(pool.id);
    const replacement = await h.client.vault.create({
      label: "Fixture",
      kind: "api_key",
      provider: "openai",
      secrets: { apiKey: "fixture-key" },
    });
    accountPools.update(pool.id, {
      members: [{ id, target: { kind: "host_credential", credentialId: replacement.id } }],
    });
    releaseFirst();
    expect((await pending).health?.[id]).toBeUndefined();
    accountPools.update(pool.id, { members: [{ id, target: { kind: "native_default" } }] });
    const controller = new AbortController();
    const canceled = accountPools.probeAll(pool.id, controller.signal);
    controller.abort();
    await canceled;
    const next = accountPools.probeAll(pool.id);
    accountPools.recordFailure(pool.id, id, { code: "auth_required" });
    expect((await next).health?.[id]?.status).toBe("invalid");
    expect(count).toBe(3);
    expect((await accountPools.probeAll(pool.id)).health?.[id]?.status).toBe("healthy");
    expect(count).toBe(4);
  });

  it("keeps executor discovery separate from model-specific exhaustion on a default pool", async () => {
    const h = await startPoolFixture();
    const { host, client, wsId, adapter } = h;
    const profile = await client.profiles.create({
      executor: "codex",
      name: "Model windows",
      mode: "managed",
      cloneBaseConfig: false,
    });
    h.authorizeTeam([profile]);
    const pool = await client.pools.create({
      executor: "codex",
      name: "Scoped subscription",
      members: [{ target: { kind: "isolated_profile", profileId: profile.id } }],
    });
    await h.bindDefaultPool(pool.id);
    const current = host.repo.agentProfile(profile.id)!;
    const account = current.lastAccountSummary!;
    const setLimits = async (rateLimits: NonNullable<AccountSummary["rateLimits"]>) => {
      host.repo.write(() => host.repo.saveAgentProfile({ ...current, lastAccountSummary: { ...account, rateLimits } }));
      const previous = host.repo.accountPool(pool.id);
      await host.executors.refresh();
      expect(host.repo.accountPool(pool.id)).toEqual(previous);
    };
    const send = (model: string) =>
      client.command("agent.create", {
        workspaceId: wsId,
        executor: "codex",
        model,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Check the model",
        mentions: [],
      });
    const spark = "gpt-5.3-codex-spark";
    const ordinary = { id: "hour", label: "Hour", scope: "ordinary" as const, usedPercent: 100, resetsAt: null };
    const available = { id: "special", label: "Special", usedPercent: 12, resetsAt: null };
    const models: [string, ...RateLimitWindowView[]][] = [
      [spark, { ...available, modelFamily: "spark" }],
      ["specific", { ...available, modelIds: ["specific"] }],
      [
        spark,
        { ...available, modelFamily: "spark" },
        { ...available, id: "alias", modelIds: ["spark", "spark-1"], usedPercent: 100 },
      ],
    ];
    for (const [model, ...windows] of models) {
      const limits = {
        ordinaryUsageAllowed: true,
        spendControlReached: false,
        updatedAt: Date.now(),
        windows: [ordinary, ...windows],
      };
      await setLimits(limits);
      expect(host.executors.info("codex")?.readiness.status).toBe("ready");
      expect(host.authResolver.resolveForProbe("codex").env.CODEX_HOME).toBe(profile.directory);
      const before = adapter.sessions.length;
      expect((await send("gpt-5")).status).toBe("rejected");
      if (windows.length > 1) expect((await send("spark")).status).toBe("rejected");
      expect(adapter.sessions).toHaveLength(before);
      const res = await send(model);
      expect(res.status, res.error?.message).toBe("accepted");
      const session = await adapter.waitForSend(before + 1);
      expect(session.options.env?.CODEX_HOME).toBe(profile.directory);
      finishTurn(session, "Done");
      await waitUntil(() => host.repo.agent(res.result!.agentId!)?.state === "idle");
    }
    for (const [allowed, window] of [
      [false, { ...available, modelFamily: "spark" }],
      [true, { ...available, modelFamily: "spark", usedPercent: 100 }],
      [true, { ...available, modelFamily: "spark", scope: "unknown" }],
    ] as const) {
      await setLimits({
        ordinaryUsageAllowed: allowed,
        spendControlReached: false,
        updatedAt: Date.now(),
        windows: [ordinary, window],
      });
      expect(() => host.authResolver.resolveForProbe("codex")).toThrow();
      expect((await send(spark)).status).toBe("rejected");
      expect(adapter.sessions).toHaveLength(models.length);
    }
  });

  it("rechecks installation changes without probing a substitute for an exhausted default", async () => {
    const { host } = await startPoolFixture();
    const adapter = createControlledAdapter("codex");
    const probe = vi.spyOn(adapter, "probe");
    let installed: string | null = null;
    const executors = new Executors([adapter], host.repo, {
      locateBinary: async () => installed,
      resolveProbeOptions: () => {
        throw new AgentFailure("rate_limited", "Default pool exhausted");
      },
    });
    cleanup.push(() => executors.close());
    for (const path of [null, process.execPath, null, process.execPath]) {
      installed = path;
      await executors.refreshOne("codex");
      expect(executors.info("codex")?.readiness).toMatchObject({
        status: path ? "needs-login" : "not-installed",
        binary: path,
        models: [],
      });
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it("rejects a removed executable after a successful probe without an installation locator", async () => {
    const { host } = await startPoolFixture();
    const adapter = createControlledAdapter("codex");
    const dir = mkdtempSync(join(tmpdir(), "pool-install-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const binary = join(dir, "test-executor");
    writeFileSync(binary, "fixture", { mode: 0o700 });
    const probe = adapter.probe.bind(adapter);
    adapter.probe = async (...args) => ({ ...(await probe(...args)), binary });
    let denied = false;
    const executors = new Executors([adapter], host.repo, {
      resolveProbeOptions: () => {
        if (denied) throw new AgentFailure("rate_limited", "Default pool exhausted");
        return undefined;
      },
    });
    cleanup.push(() => executors.close());
    await executors.refreshOne("codex");
    expect(executors.info("codex")?.readiness.status).toBe("ready");
    denied = true;
    await executors.refreshOne("codex");
    expect(executors.info("codex")?.readiness.status).toBe("needs-login");
    rmSync(binary);
    await executors.refreshOne("codex");
    expect(executors.info("codex")?.readiness.status).toBe("error");
  });

  it("keeps independent selections usable when only the default pool is exhausted", async () => {
    const h = await startPoolFixture();
    const { client, host, wsId, adapter } = h;
    const profiles = await Promise.all(
      ["Default", "Independent"].map((name) =>
        client.profiles.create({ name, executor: "codex", mode: "managed", cloneBaseConfig: false }),
      ),
    );
    h.authorizeTeam(profiles);
    const createPool = (profile: AgentProfile) =>
      client.pools.create({
        executor: "codex",
        name: profile.name,
        members: [{ target: { kind: "isolated_profile", profileId: profile.id } }],
      });
    const main = await createPool(profiles[0]!);
    const other = profiles[1]!;
    const alternative = await createPool(other);
    await h.bindDefaultPool(main.id);
    const memberId = main.members[0]!.id;
    host.accountPools.recordFailure(main.id, memberId, { code: "rate_limited" });
    const frozen = host.repo.accountPool(main.id);
    const probe = vi.spyOn(adapter, "probe");
    await host.executors.refresh();
    expect(probe).not.toHaveBeenCalled();
    expect(host.executors.info("codex")?.readiness).toMatchObject({ status: "needs-login", models: [] });
    const direct = { kind: "isolated_profile", profileId: other.id } as const;
    const pool = { kind: "account_pool", poolId: alternative.id } as const;
    const send = (authBindingOverride?: typeof direct | typeof pool | null) =>
      client.command("agent.create", {
        workspaceId: wsId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        ...(authBindingOverride !== undefined && { authBindingOverride }),
        parentId: null,
        text: "Check the selected account",
        mentions: [],
      });
    expect((await send(null)).status).toBe("rejected");
    for (const target of [direct, pool, undefined]) {
      if (!target) {
        await client.bindings.upsert({
          executor: "codex",
          scope: { kind: "workspace", workspaceId: wsId },
          target: pool,
        });
        const snapshot = host.repo.accountPool(alternative.id)!;
        const login = host.repo.agentProfile(other.id);
        const plan = host.accountPools.plan(snapshot);
        expect(plan.selected).toBeTruthy();
        expect(host.repo.accountPool(alternative.id)).toEqual(snapshot);
        expect(host.repo.agentProfile(other.id)).toEqual(login);
      }
      const before = adapter.sessions.length;
      const result = await send(target);
      expect(result.status, result.error?.message).toBe("accepted");
      const session = await adapter.waitForSend(before + 1);
      expect(session.options.env?.CODEX_HOME).toBe(other.directory);
      finishTurn(session, "Done");
      await waitUntil(() => host.repo.agent(result.result!.agentId as string)?.state === "idle");
    }
    expect(host.repo.accountPool(main.id)).toEqual(frozen);
    const confirmed = host.repo.agentProfile(other.id)!;
    host.repo.write(() => host.repo.saveAgentProfile({ ...confirmed, loginUnconfirmed: true }));
    for (const target of [direct, pool, undefined]) expect((await send(target)).status).toBe("rejected");
    expect(adapter.sessions).toHaveLength(3);
    host.repo.write(() => host.repo.saveAgentProfile(confirmed));
    host.accountPools.recordSuccess(main.id, memberId);
    probe.mockResolvedValue({
      status: "not-installed",
      models: [],
      binary: null,
      version: null,
      message: null,
      loginCommand: null,
    });
    await host.executors.refresh();
    host.accountPools.recordFailure(main.id, memberId, { code: "rate_limited" });
    await host.executors.refresh();
    expect(host.executors.info("codex")?.readiness.status).toBe("not-installed");
    expect((await send(direct)).status).toBe("rejected");
    expect((await send(pool)).status).toBe("rejected");
    expect((await send()).status).toBe("rejected");
    expect(adapter.sessions).toHaveLength(3);
  });

  it("dispatches only the available native model immediately after each member probe", async () => {
    const adapter = createControlledAdapter("codex");
    const probe = adapter.probe.bind(adapter);
    const account = (ordinary: number, spark: number): AccountSummary => ({
      id: "native-codex",
      stableIdentity: true,
      provider: "openai",
      source: "native_store",
      authKind: "subscription_oauth",
      status: "active",
      isActive: true,
      email: null,
      displayName: null,
      orgOrWorkspace: null,
      plan: "Plus",
      endpoint: null,
      expiresAt: null,
      rateLimits: {
        ordinaryUsageAllowed: null,
        spendControlReached: false,
        updatedAt: Date.now(),
        windows: [
          { id: "hour", label: "Hour", scope: "ordinary", usedPercent: ordinary, resetsAt: null },
          { id: "spark", label: "Spark", modelFamily: "spark", usedPercent: spark, resetsAt: null },
        ],
      },
    });
    adapter.probe = async (...args) => ({
      ...(await probe(...args)),
      auth: {
        topology: "single-account",
        state: "authenticated",
        activeAccountId: "native-codex",
        canSwitchAccount: false,
        canLogout: false,
        supportsIsolatedProfiles: true,
        methods: [],
        manualCommand: null,
        lastCheckedAt: Date.now(),
        accounts: [account(61, 12)],
      },
    });
    let reverse = false;
    const readRateLimits = vi.fn(async () => account(61, 12).rateLimits);
    adapter.auth = {
      readRateLimits,
      probeProfile: async () => ({
        state: "authenticated",
        account: reverse ? account(12, 100) : account(100, 12),
      }),
    };
    const { host, client, wsId } = await startPoolFixture({ adapter });
    const pool = await client.pools.create({
      executor: "codex",
      name: "Native windows",
      members: [{ target: { kind: "native_default" } }],
    });
    const memberId = pool.members[0]!.id;
    const send = (model: string) =>
      client.command("agent.create", {
        workspaceId: wsId,
        executor: "codex",
        model,
        effort: null,
        permissionMode: "ask",
        authBindingOverride: { kind: "account_pool", poolId: pool.id },
        parentId: null,
        text: "Summarize",
        mentions: [],
      });
    expect(host.accountPools.plan(pool, { model: "gpt-5" }).selected?.remaining).toBe(39);
    for (const [blocked, available] of [
      ["gpt-5", "gpt-5.3-codex-spark"],
      ["gpt-5.3-codex-spark", "gpt-5"],
    ] as const) {
      const before = adapter.sessions.length;
      const checked = await client.pools.probe(pool.id, { memberId, expectedRevision: pool.configRevision });
      expect(checked.health?.[memberId]?.status).not.toBe("cooling_down");
      expect(host.accountPools.plan(checked, { model: blocked }).selected).toBeUndefined();
      expect(host.accountPools.plan(checked, { model: available }).selected?.remaining).toBe(88);
      expect((await send(blocked)).status).toBe("rejected");
      expect(adapter.sessions).toHaveLength(before);
      const receipt = await send(available);
      expect(receipt.status, receipt.error?.message).toBe("accepted");
      const session = await adapter.waitForSend(before + 1);
      expect(session.sent).toHaveLength(1);
      finishTurn(session, "Done");
      await waitUntil(() => host.repo.agent(receipt.result!.agentId!)?.state === "idle");
      reverse = true;
    }
    expect(adapter.sessions.flatMap((session) => session.sent)).toHaveLength(2);
    expect(readRateLimits).not.toHaveBeenCalled();
  });

  it("probes native_default members during pool probeAll and marks exhausted native defaults as cooling_down", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const adapter = h.host.executors.adapter("codex");
    expect(adapter).toBeTruthy();
    const resetsAt = Date.now() + 3_600_000;
    const prevAuth = adapter!.auth;
    (adapter as { auth?: typeof prevAuth }).auth = {
      ...prevAuth,
      probeProfile: async () => ({
        state: "authenticated",
        account: {
          id: "native-codex",
          stableIdentity: true,
          provider: "openai",
          source: "native_store",
          authKind: "subscription_oauth",
          status: "rate_limited",
          email: "native@openai.test",
          displayName: "Native Codex",
          orgOrWorkspace: null,
          plan: "Plus",
          endpoint: null,
          expiresAt: null,
          rateLimits: {
            windows: [{ id: "primary", label: "5-hour window", usedPercent: 100, resetsAt, textOnly: false }],
            ordinaryUsageAllowed: false,
            spendControlReached: false,
            updatedAt: Date.now(),
          },
          isActive: true,
        },
      }),
    };

    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Native Probe Pool",
      strategy: "highest_headroom",
      members: [{ target: { kind: "native_default" }, enabled: true, priority: 0, label: "Native Default" }],
    });
    const probed = await h.client.pools.probe(pool.id, { force: true });
    const memberId = pool.members[0]!.id;
    expect(probed.health?.[memberId]?.status).toBe("cooling_down");
    expect(probed.health?.[memberId]?.cooldownUntil).toBe(resetsAt);
  });
});
