import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createHostClient } from "@ramulus/client";
import {
  type AccountPoolPolicy,
  AccountVaultRoutes,
  type AgentProfile,
  type HostCredential,
  Routes,
  SCHEDULE_ACCOUNT_REVIEW,
  SystemDoctorRoutes,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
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
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "ramulus-pools-"));
  if (!opts.home) {
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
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
      if (key)
        host.repo.saveVaultCredential({
          ...key,
          organizationId: "team",
          verifyStatus: "ok",
          lastVerifiedAt: Date.now(),
        });
    });
    return {
      scope: { kind: "workspace", workspaceId: wsId },
      allowUnknownQuota: false,
      paidFallbacks: key ? [{ credentialId: key.id, revision: key.configRevision ?? null }] : [],
      contextTransfer: [
        ...profiles.map((profile) => ({
          targetKey: `profile:${profile.id}`,
          revision: profile.configRevision ?? null,
        })),
        ...(key ? [{ targetKey: `cred:${key.id}`, revision: key.configRevision ?? null }] : []),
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

async function startResumablePool(maxSwitchesPerTurn = 1, authorizeTransfer = true) {
  const fixture = await startPoolFixture({ resumeDelay: 60_000 });
  const { client, wsId, adapter } = fixture;
  const profiles = [];
  for (const name of ["First", "Second", "Third"]) {
    profiles.push(await client.profiles.create({ name, executor: "codex", mode: "managed", cloneBaseConfig: false }));
  }
  const policy = fixture.authorizeTeam(profiles);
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
    autoSwitchOnRateLimit: true,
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
    expect(overridden.launchSettingsSessions).toContain(id);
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
    await review({ ...patch, version: edit.version! });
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
  });

  it.each([false, true])("keeps and redacts the scheduled run across a switch (failure=%s)", async (failure) => {
    const { host, scheduled, run, adapter, agentId, runId, origin } = await startScheduledPool();
    const initialTurnId = run().turnId;
    const message = "member@example.invalid token=synthetic-token confidential.txt";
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
    scheduled.emit({ type: "error", code: "rate_limited", message: "Limit", retryable: true });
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
    first.emit({ type: "error", code: "rate_limited", message: "Limit", retryable: true });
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
    adapter.sessions.at(-1)!.emit({ type: "error", code: "rate_limited", message: "Limit", retryable: true });
    await waitUntil(() => count() > 3 || host.repo.agent(agentId)?.state === "failed");
    expect(count()).toBe(3);
    expect(host.repo.agent(agentId)?.poolLease?.switchCount).toBe(0);
  });

  it.each([false, true])("does not switch accounts after schedule revocation (partial output=%s)", async (partial) => {
    const { scheduled, client, scheduleId, run, adapter, host, agentId } = await startScheduledPool();
    if (partial) scheduled.emit({ type: "text.delta", key: "part", delta: "Partial report" });
    await client.command("schedule.setExecution", { scheduleId, revision: 1, allowed: false });
    scheduled.emit({ type: "error", code: "rate_limited", message: "Limit", retryable: true });
    await waitUntil(() => run().status === "failed" || adapter.sessions.flatMap((session) => session.sent).length > 2);
    expect(host.repo.agent(agentId)?.poolLease?.switchCount).toBe(0);
    expect(adapter.sessions.flatMap((session) => session.sent)).toHaveLength(2);
    expect(run().status).toBe("failed");
  });

  it.each([false, true])("keeps the switch limit after disconnect (partial output=%s)", async (partial) => {
    const { first, adapter, client, host, agentId, profiles } = await startResumablePool();
    if (partial) first.emit({ type: "text.delta", key: "partial", delta: "First section" });
    first.emit({ type: "error", code: "rate_limited", message: "Limit", retryable: true });
    const second = await adapter.waitForSend(2);
    expect(second.options.env?.CODEX_HOME).toBe(profiles[1]?.directory);
    second.emit({ type: "session.ref", ref: second.nativeRef()! });
    second.crash();
    await waitUntil(() => host.repo.agent(agentId)?.autoResumeState?.status === "scheduled");
    await client.command("autoResume.triggerNow", { agentId });
    const resumed = await adapter.waitForSend(3);
    expect(resumed.options.env?.CODEX_HOME).toBe(profiles[1]?.directory);
    expect(host.repo.latestTurn(agentId)?.poolRecovery?.triedMemberIds).toHaveLength(1);
    resumed.emit({ type: "error", code: "billing_required", message: "Account limit", retryable: false });
    await waitUntil(() => host.repo.agent(agentId)?.state === "failed" || adapter.sessions.length > 3);
    expect(adapter.sessions).toHaveLength(3);
    expect(host.repo.agent(agentId)?.poolLease?.switchCount).toBe(1);
    expect(host.repo.latestTurn(agentId)?.accountAttempts?.at(-1)?.reason).toBe("billing_required");
  });

  it("excludes earlier attempts after a restart even if their cooldown was cleared", async () => {
    const fixture = await startResumablePool(2);
    const { first, adapter, client, agentId, pool, profiles, home } = fixture;
    first.emit({ type: "text.delta", key: "partial", delta: "Partial result" });
    first.emit({ type: "error", code: "rate_limited", message: "Limit", retryable: true });
    const second = await adapter.waitForSend(2);
    second.emit({ type: "session.ref", ref: second.nativeRef()! });
    await client.pools.clearCooldown(pool.id, pool.members[0]!.id);
    second.cancel = async () => second.emit({ type: "turn.done", status: "interrupted", message: "Restart" });
    await fixture.closeServer();
    await fixture.closeHost();
    const reopened = await startPoolFixture({ home, resumeDelay: 25 });
    await waitUntil(() => reopened.adapter.sessions.length > 0, 5000, "resume after Host restart");
    const resumed = await reopened.adapter.waitForSend(1);
    expect(resumed.options.env?.CODEX_HOME).toBe(profiles[1]?.directory);
    resumed.emit({ type: "error", code: "rate_limited", message: "Limit", retryable: true });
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
    first.emit({ type: "session.ref", ref: first.nativeRef()! });
    first.crash();
    await waitUntil(() => host.repo.agent(agentId)?.autoResumeState?.status === "scheduled");
    if (change === "policy") {
      await client.pools.update(pool.id, { expectedRevision: pool.configRevision, maxSwitchesPerTurn: 2 });
    } else {
      host.accountPools.recordFailure(pool.id, pool.members[0]!.id, { code: "rate_limited" });
    }
    await client.command("autoResume.triggerNow", { agentId });
    await waitUntil(() => host.repo.latestTurn(agentId)?.status === "failed" || adapter.sessions.length > 1);
    expect(adapter.sessions).toHaveLength(1);
    expect(host.repo.agent(agentId)?.poolLease?.memberId).toBe(pool.members[0]?.id);
    expect(host.repo.latestTurn(agentId)?.accountAttempts).toBeUndefined();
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
      else first.emit({ type: "error", code: "rate_limited", message: "Limit", retryable: true });
    };
    await client.command("agent.stop", { agentId });
    await waitUntil(() => host.repo.latestTurn(agentId)?.status !== "running");
    expect(host.repo.latestTurn(agentId)?.interruptionKind).toBe("user_stop");
    expect(host.repo.agent(agentId)?.autoResumeState?.status).not.toBe("scheduled");
    expect(host.repo.agent(agentId)?.poolLease?.switchCount).toBe(0);
    expect(adapter.sessions).toHaveLength(1);
  });

  it.each(["quota", "disconnect"])("never reassigns during a blocking question followed by %s", async (event) => {
    const { first, adapter, host, agentId } = await startResumablePool();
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
    if (event === "disconnect") first.crash();
    else first.emit({ type: "error", code: "rate_limited", message: "Limit", retryable: true });
    await waitUntil(() => host.repo.latestTurn(agentId)?.status !== "running");
    expect(host.repo.latestTurn(agentId)?.interruptedWaitingForHuman).toBe(true);
    expect(host.repo.agent(agentId)?.autoResumeState?.status).not.toBe("scheduled");
    expect(host.repo.agent(agentId)?.poolLease?.switchCount).toBe(0);
    expect(adapter.sessions).toHaveLength(1);
  });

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
    const sent = await fixture.client.command("agent.send", { agentId, text: "Continue", mentions: [], mode: "queue" });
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
    const send = () => client.command("agent.send", { agentId, text: "Next message", mentions: [], mode: "queue" });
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
    expect(agent().accountTransfer).toBeNull();
  });

  it.each(["manual", "calendar"])("holds %s work until the original account is restored", async (trigger) => {
    let now = Date.UTC(2026, 11, 26, 8, 1);
    const { client, wsId, host, adapter } = await startPoolFixture({ scheduleNow: () => now });
    const create = (name: string) =>
      client.profiles.create({ name, executor: "codex", mode: "managed", cloneBaseConfig: false });
    const original = await create("C");
    const alternate = await create("D");
    const bind = async (profileId: string) => {
      await client.bindings.upsert({
        executor: "codex",
        scope: { kind: "executor_default" },
        target: { kind: "isolated_profile", profileId },
      });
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

  it("pins without changing the shared login and recovers a dropped shared switch exactly once", async () => {
    const adapter = createControlledAdapter("codex");
    const probe = adapter.probe.bind(adapter);
    let active = "A";
    let switchCount = 0;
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
          organizationId: id,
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
    const confirmed = await client.agentAuth!.switchAccount("codex", {
      accountId: "B",
      provider: "openai",
      organizationId: "B",
      expectedActiveOrganizationId: "A",
      expectedActiveAccountId: "A",
    });
    expect(confirmed.executor?.auth?.activeAccountId).toBe("B");
    expect(writes).toHaveLength(1);
    expect(switchCount).toBe(1);
    await expect(
      client.agentAuth!.switchAccount("codex", { accountId: "B", provider: "openai", expectedActiveAccountId: "A" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(switchCount).toBe(1);
    await expect(
      client.agentAuth!.switchAccount("codex", { accountId: "A", provider: "openai", expectedActiveAccountId: "B" }),
    ).rejects.toMatchObject({ status: 409 });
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
  it("recovers dropped pool and binding responses by receipt without repeating a write", async () => {
    const fixture = await startPoolFixture();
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
    const pool = await operator.pools!.create({
      executor: "codex",
      name: "One",
      members: [{ target: { kind: "native_default" }, enabled: true, priority: 0 }],
    });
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
    cleanup.push(() => rmSync(sharedHome, { recursive: true, force: true }));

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

    // Manual clear cooldown removes the cooldown record (back to default healthy)
    const cleared = await h2.client.pools.clearCooldown(pool.id, firstMemberId);
    expect(cleared.health?.[firstMemberId]).toBeUndefined();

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
      message: "429 Too Many Requests",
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
      const editRequest = "Refactor config and run tests";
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
        message: "429 Quota reached mid-turn",
        retryable: true,
        retryAfterSec: 600,
      });

      if (!settled) {
        await waitUntil(() => h.host.repo.agent(agentId)?.state === "failed", 4000, "unsettled tool paused");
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
    s3.emit({ type: "error", code: "rate_limited", message: "429 during pending approval", retryable: true });
    await waitUntil(
      () => h.host.repo.agent(agentId2)?.state === "failed",
      4000,
      "pending approval turn failed without failover",
    );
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

    await h.client.command("agent.send", {
      agentId: parentId,
      text: "Parent turn 2 on B",
      mentions: [],
      mode: "queue",
    });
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

    await h.client.command("agent.send", {
      agentId: parentId,
      text: "Parent turn 3 back on A",
      mentions: [],
      mode: "queue",
    });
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
    const events = await fetch(`${h.origin}${Routes.events}?since=${before}`, {
      headers: agentHeaders,
      signal: AbortSignal.timeout(5000),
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
    expect(resolve().resolvedPoolMemberId).toBe(id);
    h.host.accountPools.recordFailure(pool.id, id, { code: "auth_required" });
    expect(resolve).toThrow(expect.objectContaining({ code: "auth_required" }));
    expect(() => h.host.authResolver.resolveForProbe("codex")).toThrow(
      expect.objectContaining({ code: "auth_required" }),
    );
    expect(() => h.host.accountPools.clearCooldown(pool.id, id)).toThrow(/login/);
    h.host.accountPools.recordSuccess(pool.id, id);
    h.host.accountPools.recordFailure(pool.id, id, { code: "rate_limited", retryAfterSec: 90 });
    expect(resolve).toThrow(expect.objectContaining({ code: "rate_limited" }));
    h.host.accountPools.clearCooldown(pool.id, id);
    expect(resolve().resolvedPoolMemberId).toBe(id);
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
          return { state: index === 1 ? "unauthenticated" : "authenticated", account: null };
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
