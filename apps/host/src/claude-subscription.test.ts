import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountPool,
  type AccountSummary,
  type ClaudeSubscriptionWindow,
  Command,
  poolModelCooldowns,
  type Turn,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountPoolService } from "./agents/account-pools.ts";
import { claudeObservation } from "./agents/claude-subscription.ts";
import { executeCommand } from "./application/commands.ts";
import { createHost } from "./host.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const opus = "claude-opus-4-6";
const sonnet = "claude-sonnet-4-6";
const day = 86_400_000;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0)) await close();
});

function notice(status: "allowed" | "rejected", model: string, resetsAt: number, observedAt = Date.now()) {
  const window: ClaudeSubscriptionWindow = model === sonnet ? "seven_day_sonnet" : "seven_day_opus";
  return {
    type: "status.notice" as const,
    level: "info" as const,
    message: "",
    code: "rate_limited" as const,
    rateLimitType: window,
    rateLimitStatus: status,
    usedPercent: status === "allowed" ? 25 : 100,
    claudeSubscription: {
      window,
      model,
      resetsAt,
      observedAt,
      isUsingOverage: false as const,
      ...(status === "allowed" ? { nativeTurnId: "reply" } : {}),
    },
  };
}

async function fixture() {
  // Freeze only the wall clock. Polling a fake timer would shift the exact reset boundary.
  vi.setSystemTime(Date.now());
  const home = mkdtempSync(join(tmpdir(), "claude-review-"));
  const adapter = createControlledAdapter("claude");
  const login: AccountSummary = {
    id: "subscription",
    organizationId: "org",
    stableIdentity: true,
    isActive: true,
    provider: "anthropic",
    source: "isolated_profile",
    authKind: "subscription_oauth",
    status: "active",
    displayName: "Subscription",
    email: null,
    endpoint: null,
    expiresAt: null,
    plan: "Team",
    orgOrWorkspace: "Team",
    rateLimits: null,
  };
  const probe = vi.fn(
    async (): Promise<{ state: "authenticated" | "unknown"; account: AccountSummary | null }> => ({
      state: "authenticated",
      account: login,
    }),
  );
  adapter.auth = { probeProfile: probe };
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Claude review",
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      routes: [{ kind: "lan", origin: "https://host.invalid" }],
      env: { PATH: "", HOME: home, RAMULUS_DISABLE_LOCAL_DISCOVERY: "1", RAMULUS_VAULT_FILE_ONLY: "1" },
    },
  );
  cleanup.push(async () => {
    await host.close();
    rmSync(home, { force: true, recursive: true });
  });
  await host.executors.refresh();
  const repo = host.repo;
  const workspaceId = repo.workspaces()[0]!.id;
  const profile = await host.profiles.create({
    executor: "claude",
    mode: "managed",
    name: "Claude",
    cloneBaseConfig: false,
  });
  repo.write(() =>
    repo.saveAgentProfile({
      ...profile,
      loginUnconfirmed: false,
      lastAccountSummary: {
        ...login,
        rateLimits: {
          ordinaryUsageAllowed: null,
          spendControlReached: null,
          updatedAt: Date.now(),
          windows: [{ id: "other", label: "Other", scope: "global", usedPercent: 10, resetsAt: null }],
        },
      },
    }),
  );
  const target = { kind: "isolated_profile" as const, profileId: profile.id };
  const pool = host.accountPools.create({ executor: "claude", name: "Pool", members: [{ target }] });
  const memberId = pool.members[0]!.id;
  const review = { memberId, expectedRevision: pool.configRevision };
  const send = async (model: string, direct = false) => {
    const index = adapter.sessions.length;
    const receipt = await executeCommand(
      { ...host, authority: { id: "local-operator" } },
      Command.parse({
        type: "agent.create",
        commandId: randomUUID(),
        workspaceId,
        executor: "claude",
        parentId: null,
        permissionMode: "ask",
        text: "User message",
        mentions: [],
        model,
        effort: null,
        authBindingOverride: direct
          ? { ...target, expectedRevision: profile.configRevision }
          : { kind: "account_pool", poolId: pool.id, expectedRevision: pool.configRevision },
      }),
    );
    expect(receipt.status, receipt.error?.message).toBe("accepted");
    const session = await adapter.waitForSend(index + 1);
    expect(session.options.env?.CLAUDE_CONFIG_DIR).toBe(profile.directory);
    const id = receipt.result!.agentId!;
    return {
      session,
      settled: (status: string) => vi.waitFor(() => expect(repo.latestTurn(id)?.status).toBe(status)),
    };
  };
  const deny = async (model: string, resetsAt: number, retryAfterSec = 60) => {
    const { session, settled } = await send(model);
    session.emit(notice("rejected", model, resetsAt));
    session.emit({
      type: "error",
      code: "rate_limited",
      message: "Account rate limit",
      retryable: true,
      retryAfterSec,
    });
    await settled("failed");
  };
  const direct = async (model = opus) => {
    const { session, settled } = await send(model, true);
    session.emit({ type: "turn.nativeAnchor", nativeTurnId: "reply" });
    session.emit({ type: "text.done", key: "msg", text: "Reply" });
    return {
      session,
      finish: async (status: "completed" | "interrupted" = "completed") => {
        session.emit({ type: "turn.done", status, message: null });
        await settled(status);
      },
    };
  };
  const cooldowns = () => poolModelCooldowns(AccountPool.parse(repo.accountPool(pool.id)), memberId);
  const check = () => host.accountPools.probeAll(pool.id, undefined, review);
  const select = (model = opus) => host.accountPools.selectMember(pool.id, { model, workspaceId })?.kind;
  return {
    host,
    repo,
    profile,
    login,
    probe,
    adapter,
    target,
    pool,
    review,
    send,
    deny,
    direct,
    cooldowns,
    check,
    select,
  };
}

describe("Claude isolated subscription review", () => {
  it("requires a separately completed direct request and a targeted fresh login before redispatching only Opus", async () => {
    const { host, repo, profile, login, probe, adapter, pool, review, send, deny, direct, cooldowns, check, select } =
      await fixture();
    const reset = Date.now() + 4 * day;
    await deny(opus, reset);
    await deny(sonnet, reset + day);
    expect(cooldowns()).toMatchObject([
      { model: opus, cooldownUntil: reset, claude: { window: "seven_day_opus" } },
      { model: sonnet, cooldownUntil: reset + day, claude: { window: "seven_day_sonnet" } },
    ]);
    const other = cooldowns()[1];
    vi.setSystemTime(reset + 1);
    await check();
    expect(select()).toBe("exhausted");
    expect(adapter.sessions).toHaveLength(2);
    const request = await direct();
    const next = reset + 3 * day;
    request.session.emit(notice("allowed", opus, next));
    vi.setSystemTime(reset + 100);
    await request.finish();
    expect(cooldowns()[0]?.claude?.reading).toMatchObject({
      observedAt: reset + 1,
      completedAt: reset + 100,
      resetsAt: next,
      usedPercent: 25,
    });
    const pending = cooldowns();
    const denied = repo.agentProfile(profile.id)?.lastAccountSummary?.rateLimits;
    expect(denied?.windows.find((window) => window.id === "runtime-opus")).toMatchObject({
      usedPercent: 100,
      resetsAt: reset,
      rejectedAt: expect.any(Number),
    });
    vi.setSystemTime(reset + 200);
    const refreshed = { ...login, displayName: "Updated subscription" };
    probe.mockResolvedValueOnce({ state: "authenticated", account: refreshed });
    await expect(host.profiles.probe(profile.id, undefined, { force: true })).resolves.toEqual({
      state: "authenticated",
      account: refreshed,
    });
    const checked = repo.agentProfile(profile.id);
    expect(checked?.configRevision).toBe(profile.configRevision);
    expect(checked?.loginUnconfirmed).toBe(false);
    expect(checked?.lastAccountSummary).toEqual({ ...refreshed, rateLimits: denied });
    expect(cooldowns()).toEqual(pending);
    expect(select()).toBe("exhausted");
    await host.accountPools.probeAll(pool.id, undefined, { force: true });
    expect(select()).toBe("exhausted");
    expect(adapter.sessions).toHaveLength(3);
    probe.mockResolvedValueOnce({ state: "unknown", account: null });
    await check();
    expect(select()).toBe("exhausted");
    // Use a new service to rule out any in-memory allowance or cached probe.
    const service = new AccountPoolService({ repo, profiles: host.profiles, vault: host.vault });
    probe.mockClear();
    await Promise.all([service.probeAll(pool.id, undefined, review), service.probeAll(pool.id, undefined, review)]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(adapter.sessions).toHaveLength(3);
    expect(cooldowns()).toEqual([other]);
    expect(repo.agentProfile(profile.id)?.lastAccountSummary?.rateLimits).toMatchObject({
      ordinaryUsageAllowed: null,
      spendControlReached: null,
      updatedAt: reset + 1,
      windows: [
        { id: "runtime-sonnet", usedPercent: 100, resetsAt: reset + day },
        { id: "runtime-opus", usedPercent: 25, resetsAt: next },
        { id: "other", usedPercent: 10 },
      ],
    });
    expect(select(sonnet)).toBe("exhausted");
    expect(select()).toBe("selected");
    const accepted = await send(opus);
    accepted.session.emit({ type: "text.done", key: "ok", text: "OK" });
    accepted.session.emit({ type: "turn.done", status: "completed", message: null });
    await accepted.settled("completed");
    expect(cooldowns()).toEqual([other]);
  });

  it("never credits a request started on the deadline, interruption, ordinary success, warning or another model", async () => {
    const { deny, direct, cooldowns, check, select } = await fixture();
    const reset = Date.now() + day;
    const deadline = reset + day;
    await deny(opus, reset, (2 * day) / 1000);
    expect(cooldowns()[0]?.cooldownUntil).toBe(deadline);
    vi.setSystemTime(deadline);
    const early = await direct();
    vi.setSystemTime(deadline + 1);
    early.session.emit(notice("allowed", opus, deadline + day));
    await early.finish();
    const interrupted = await direct();
    interrupted.session.emit(notice("allowed", opus, deadline + day));
    await interrupted.finish("interrupted");
    const success = await direct();
    await success.finish();
    const warning = await direct();
    warning.session.emit({ ...notice("allowed", opus, deadline + day), rateLimitStatus: "allowed_warning" });
    await warning.finish();
    const other = await direct("claude-opus-4-5");
    other.session.emit(notice("allowed", "claude-opus-4-5", deadline + day));
    await other.finish();
    expect(cooldowns()[0]?.claude?.reading).toBeUndefined();
    await check();
    expect(select()).toBe("exhausted");
  });

  it("refuses shared membership, expired proof and a newer denial racing the login probe", async () => {
    const { host, repo, profile, login, probe, target, pool, review, deny, direct, cooldowns, check, select } =
      await fixture();
    const reset = Date.now() + day;
    await deny(opus, reset);
    vi.setSystemTime(reset + 1);
    const observe = async () => {
      const request = await direct();
      request.session.emit(notice("allowed", opus, Date.now() + day));
      await request.finish();
    };
    const duplicate = host.accountPools.create({ executor: "claude", name: "Duplicate", members: [{ target }] });
    await observe();
    expect(cooldowns()[0]?.claude?.reading).toBeUndefined();
    host.accountPools.remove(duplicate.id);
    await observe();
    vi.setSystemTime(Date.now() + day);
    await check();
    expect(select()).toBe("exhausted");
    await observe();
    expect(cooldowns()[0]?.claude?.reading?.resetsAt).toBeGreaterThan(Date.now());
    probe.mockImplementationOnce(async () => {
      host.accountPools.recordFailure(pool.id, review.memberId, {
        model: opus,
        code: "rate_limited",
        retryAfterSec: 120,
      });
      return { state: "authenticated", account: login };
    });
    await check();
    expect(select()).toBe("exhausted");
    expect(cooldowns()[0]?.claude).toBeUndefined();
    expect(repo.agentProfile(profile.id)?.lastAccountSummary?.rateLimits?.windows[0]?.usedPercent).toBe(100);
  });

  it("invalidates the previous measurement on a later direct rejection without a trustworthy reset", async () => {
    const { deny, direct, check, select, cooldowns, send } = await fixture();
    const reset = Date.now() + day;
    await deny(opus, reset);
    vi.setSystemTime(reset + 1);
    const request = await direct();
    request.session.emit(notice("allowed", opus, reset + day));
    await request.finish();
    expect(cooldowns()[0]?.claude?.reading).toBeDefined();
    const later = await send(opus, true);
    later.session.emit({ type: "error", code: "rate_limited", message: "Account rate limit", retryable: true });
    await later.settled("failed");
    await check();
    expect(select()).toBe("exhausted");
    expect(cooldowns()).toHaveLength(1);
  });

  it("cannot consume an old pool generation even after reviewing the new revision", async () => {
    const { host, pool, review, deny, direct, cooldowns, select } = await fixture();
    const reset = Date.now() + day;
    await deny(opus, reset);
    vi.setSystemTime(reset + 1);
    const request = await direct();
    request.session.emit(notice("allowed", opus, reset + day));
    await request.finish();
    const pending = cooldowns();
    expect(pending[0]?.claude?.reading).toBeDefined();
    const updated = host.accountPools.update(pool.id, { name: "Edited", expectedRevision: pool.configRevision! });
    await expect(host.accountPools.probeAll(pool.id, undefined, review)).rejects.toMatchObject({
      code: "pool_changed",
    });
    await host.accountPools.probeAll(pool.id, undefined, { ...review, expectedRevision: updated.configRevision });
    expect(cooldowns()).toEqual(pending);
    expect(select()).toBe("exhausted");
  });

  it("keeps the old denial and reading separate when an ordinary login check finds another account", async () => {
    const { host, repo, profile, login, probe, pool, review, deny, direct, check, cooldowns, select } = await fixture();
    const reset = Date.now() + day;
    await deny(opus, reset);
    vi.setSystemTime(reset + 1);
    const request = await direct();
    request.session.emit(notice("allowed", opus, reset + day));
    await request.finish();
    const pending = cooldowns();
    expect(pending[0]?.claude?.reading).toBeDefined();
    const replacement = { ...login, id: "another-subscription" };
    probe.mockResolvedValueOnce({ state: "authenticated", account: replacement });
    await host.profiles.probe(profile.id, undefined, { force: true });
    const changed = repo.agentProfile(profile.id);
    expect(changed?.configRevision).not.toBe(profile.configRevision);
    expect(changed?.loginUnconfirmed).toBe(true);
    expect(changed?.lastAccountSummary).toEqual(replacement);
    expect(select()).toBe("exhausted");
    const current = repo.accountPool(pool.id)!;
    expect(current.configRevision).not.toBe(review.expectedRevision);
    const calls = probe.mock.calls.length;
    await expect(check()).rejects.toMatchObject({ code: "pool_changed" });
    expect(probe).toHaveBeenCalledTimes(calls);
    expect(repo.agentProfile(profile.id)).toEqual(changed);
    expect(cooldowns()).toEqual(pending);

    // Reviewing the updated pool can find the original login, but cannot reuse its old generation.
    await host.accountPools.probeAll(pool.id, undefined, {
      memberId: review.memberId,
      expectedRevision: current.configRevision,
    });
    expect(probe).toHaveBeenCalledTimes(calls + 1);
    expect(repo.agentProfile(profile.id)?.lastAccountSummary).toEqual(login);
    expect(repo.agentProfile(profile.id)?.loginUnconfirmed).toBe(true);
    expect(cooldowns()).toEqual(pending);
    expect(select()).toBe("exhausted");
  });

  it("publishes the changed profile once when a member check retires its own pool revision", async () => {
    const { host, repo, profile, login, probe, pool, review, check } = await fixture();
    const replacement = { ...login, id: "new-subscription" };
    probe.mockResolvedValue({ state: "authenticated", account: replacement });
    let expectedRevision = review.expectedRevision;
    for (const loginUnconfirmed of [true, false]) {
      const cursor = repo.lastSeq();
      const updated = await host.accountPools.probeAll(pool.id, undefined, {
        memberId: review.memberId,
        expectedRevision,
      });
      expect(updated.configRevision).not.toBe(expectedRevision);
      expectedRevision = updated.configRevision;
      const events = repo.eventsSince(cursor);
      expect(events.filter((event) => event.type === "pools.updated")).toHaveLength(1);
      const changes = events.filter((event) => event.type === "profiles.updated");
      expect(changes).toHaveLength(1);
      const saved = repo.agentProfile(profile.id);
      expect(saved).toMatchObject({ loginUnconfirmed, lastAccountSummary: replacement });
      expect(changes[0]!.profiles.find((item) => item.id === profile.id)).toEqual(saved);

      const after = repo.lastSeq();
      await expect(check()).rejects.toMatchObject({ code: "pool_changed" });
      expect(repo.eventsSince(after)).toEqual([]);
    }
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("requires a matching check if the login changes again before confirmation", async () => {
    const { host, repo, profile, login, probe, pool } = await fixture();
    const read = async (id: string) => {
      probe.mockResolvedValueOnce({ state: "authenticated", account: { ...login, id } });
      await host.profiles.probe(profile.id, undefined, { force: true });
      const saved = repo.agentProfile(profile.id)!;
      expect(saved.lastAccountSummary?.id).toBe(id);
      return {
        pending: saved.loginUnconfirmed,
        revision: saved.configRevision,
        pool: repo.accountPool(pool.id)!.configRevision,
      };
    };
    const first = await read("second-login");
    expect(first.pending).toBe(true);
    const next = await read("third-login");
    expect(next.pending).toBe(true);
    expect(next.revision).not.toBe(first.revision);
    expect(next.pool).not.toBe(first.pool);
    const verified = await read("third-login");
    expect(verified.pending).toBe(false);
    expect(verified.revision).toBe(next.revision);
    expect(verified.pool).not.toBe(next.pool);
  });

  it("does not use another organization to release the denial", async () => {
    const { repo, profile, login, probe, deny, direct, check, cooldowns, select } = await fixture();
    const reset = Date.now() + day;
    await deny(opus, reset);
    vi.setSystemTime(reset + 1);
    const request = await direct();
    request.session.emit(notice("allowed", opus, reset + day));
    await request.finish();
    const pending = cooldowns();
    expect(pending[0]?.claude?.reading).toBeDefined();
    probe.mockResolvedValueOnce({ state: "authenticated", account: { ...login, organizationId: "different" } });
    await check();
    expect(repo.agentProfile(profile.id)?.loginUnconfirmed).toBe(true);
    expect(cooldowns()).toEqual(pending);
    expect(select()).toBe("exhausted");
  });

  it("requires a single user dispatch, the exact native anchor, model, window, and measured subscription metadata", () => {
    const now = Date.now();
    const attempt = {
      source: "conversation",
      route: "isolated_profile",
      reference: "profile",
      revision: "v1",
      subject: "subject",
      billing: "subscription",
      poolId: null,
      memberId: null,
      at: now,
      outcome: "accepted",
    } as const;
    const turn: Turn = {
      id: "turn",
      agentId: "agent",
      index: 1,
      status: "running",
      startedAt: now,
      endedAt: null,
      message: null,
      executor: "claude",
      model: opus,
      nativeTurnId: "reply",
      accountAttempts: [attempt],
    };
    const reading = notice("allowed", opus, now + day, now);
    expect(claudeObservation(turn, reading, now)).not.toBeNull();
    for (const patch of [
      { origin: "auto_resume" as const },
      { origin: "schedule" as const },
      { executor: "codex" },
      { model: sonnet },
      { nativeTurnId: "other" },
      { accountAttempts: [attempt, attempt] },
      { accountAttempts: [{ ...attempt, submitted: false }] },
      { accountAttempts: [{ ...attempt, billing: "metered" as const }] },
      { accountAttempts: [{ ...attempt, source: "workspace" as const }] },
      { accountAttempts: [{ ...attempt, poolId: "pool", memberId: "member" }] },
    ])
      expect(claudeObservation({ ...turn, ...patch }, reading, now)).toBeNull();
    for (const patch of [
      { claudeSubscription: undefined },
      { usedPercent: undefined },
      { usedPercent: 100 },
      { rateLimitType: "seven_day_sonnet" },
      { claudeSubscription: { ...reading.claudeSubscription, isUsingOverage: true } },
      { claudeSubscription: { ...reading.claudeSubscription, observedAt: now - 1 } },
      { claudeSubscription: { ...reading.claudeSubscription, observedAt: now + 1 } },
      { claudeSubscription: { ...reading.claudeSubscription, resetsAt: now } },
    ])
      expect(claudeObservation(turn, { ...reading, ...patch }, now)).toBeNull();
  });
});
