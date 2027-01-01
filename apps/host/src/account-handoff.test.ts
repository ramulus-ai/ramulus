import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentProfile,
  accountBindingPreview,
  Command,
  type CommandOf,
  type DeviceGrant,
  type ExecutorBinding,
  type LibraryAdoption,
  type Receipt,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admitAccount, assertHandoffTarget, verifyAccountAdmission } from "./application/agents/account-handoff.ts";
import { dispatchWork, prepareWork } from "./application/agents/dispatch.ts";
import { executeCommand } from "./application/commands.ts";
import { createHost } from "./host.ts";
import { createControlledAdapter, fullCaps } from "./testing/controlled-adapter.ts";
import { handoffAccount } from "./testing/handoff-account.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

type Create = CommandOf<"agent.create">;
const fixed = (profile: AgentProfile) => ({
  kind: "isolated_profile" as const,
  profileId: profile.id,
  expectedRevision: profile.configRevision ?? null,
});

async function fixture(status: "ready" | "needs-login" | "not-installed" = "ready", shared = false) {
  // Device grants recheck the canonical workspace path. macOS temp roots can be aliases.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "handoff-")));
  const codex = createControlledAdapter("codex", { ...fullCaps, fork: true });
  if (shared) codex.auth = { pinAccount: (target) => ({ env: { FIXTURE_PIN: target.accountId }, extraArgs: [] }) };
  const probe = codex.probe;
  codex.probe = async (...args) => ({
    ...(await probe(...args)),
    status,
    ...(shared ? { auth: handoffAccount("codex").auth } : {}),
  });
  const nativeFork = vi.fn<NonNullable<typeof codex.fork>>(async () => {
    throw new Error("Unauthorized native fork");
  });
  codex.fork = nativeFork;
  const claude = createControlledAdapter("claude");
  const otherProbe = claude.probe;
  if (shared)
    claude.probe = async (...args) => ({ ...(await otherProbe(...args)), auth: handoffAccount("claude").auth });
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Account test",
    },
    {
      adapters: [codex, claude],
      probeOnStart: false,
      routes: [{ kind: "lan", origin: "https://host.invalid" }],
      env: { PATH: "", HOME: home, RAMULUS_DISABLE_LOCAL_DISCOVERY: "1", RAMULUS_VAULT_FILE_ONLY: "1" },
    },
  );
  cleanup.push(async () => {
    await host.close();
    await rm(home, { force: true, recursive: true, maxRetries: 5 });
  });
  await host.executors.refresh();
  const repo = host.repo;
  const workspaceId = repo.workspaces()[0]!.id;
  const profile = async (name: string, organizationId: string | null = "team") => {
    const created = await host.profiles.create({ executor: "codex", mode: "managed", name, cloneBaseConfig: false });
    const verified: AgentProfile = {
      ...created,
      lastAccountSummary: {
        id: name,
        provider: "openai",
        source: "isolated_profile",
        authKind: "subscription_oauth",
        status: "active",
        isActive: true,
        ...(organizationId ? { organizationId } : {}),
        stableIdentity: true,
        email: null,
        displayName: name,
        plan: "Team",
        orgOrWorkspace: organizationId,
        endpoint: null,
        expiresAt: null,
        rateLimits: {
          ordinaryUsageAllowed: true,
          spendControlReached: false,
          windows: [{ id: "hour", label: "Hour", usedPercent: 42, resetsAt: null }],
          updatedAt: Date.now(),
        },
      },
    };
    repo.write(() => repo.saveAgentProfile(verified));
    return verified;
  };
  const bind = (target: ExecutorBinding["target"]) => {
    const binding: ExecutorBinding = {
      id: "bind-workspace",
      scope: { kind: "workspace", workspaceId },
      executor: "codex",
      target,
      envOverrides: {},
      customBinary: null,
      updatedAt: Date.now(),
    };
    repo.write(() => repo.saveExecutorBinding(binding));
    return accountBindingPreview(binding, {
      profile: (id) => repo.agentProfile(id),
      credential: (id) => repo.vaultCredential(id),
      pool: (id) => repo.accountPool(id),
    });
  };
  const create = (patch: Partial<Create> = {}): Create => ({
    type: "agent.create",
    commandId: randomUUID(),
    workspaceId,
    executor: "codex",
    parentId: null,
    permissionMode: "ask",
    text: "task",
    mentions: [],
    model: null,
    effort: null,
    ...patch,
  });
  const run = (command: Command, actor = "local-operator") =>
    executeCommand({ ...host, authority: { id: actor } }, Command.parse(command));
  let completed = 0;
  const finish = async (receipt: Receipt) => {
    expect(receipt.status, receipt.error?.message).toBe("accepted");
    const id = receipt.result!.agentId!;
    const session = await codex.waitForSend(++completed);
    session.emit({ type: "text.done", key: "msg", text: "Done" });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(repo.agent(id)?.state).toBe("idle"));
    return id;
  };
  return { host, repo, codex, claude, profile, bind, create, run, finish, nativeFork };
}

describe("account dispatch admission", () => {
  it("compares the preview to the resolved parent choice and preserves explicit null and cross-executor choices", async () => {
    const { repo, codex, claude, profile, bind, create, run, finish } = await fixture();
    const a = await profile("A"),
      b = await profile("B"),
      c = await profile("C");
    const expectedDefault = bind({ kind: "isolated_profile", profileId: a.id });
    const parentId = await finish(await run(create({ authBindingOverride: fixed(b) })));
    expect((await run(create({ parentId, expectedDefault }))).error?.code).toBe("account_changed");
    expect(codex.sessions).toHaveLength(1);
    for (const [patch, expected] of [
      [{}, b],
      [{ authBindingOverride: null, expectedDefault }, a],
      [{ authBindingOverride: fixed(c) }, c],
    ] as const) {
      await finish(await run(create({ parentId, ...patch })));
      expect(codex.sessions.at(-1)?.options.env?.CODEX_HOME).toBe(expected.directory);
    }
    const matching = bind({ kind: "isolated_profile", profileId: b.id });
    await finish(await run(create({ parentId, expectedDefault: matching })));
    expect(codex.sessions.at(-1)?.options.env?.CODEX_HOME).toBe(b.directory);
    const other = await run(create({ parentId, executor: "claude" }));
    expect(other.status).toBe("accepted");
    expect(repo.agent(other.result!.agentId!)?.authBindingOverride).toBeFalsy();
    expect((await claude.waitForSend(1)).options.env?.CODEX_HOME).toBeUndefined();
    repo.write(() => repo.saveAgentProfile({ ...b, configRevision: "changed" }));
    expect((await run(create({ parentId }))).error?.code).toBe("account_changed");
  });

  it("uses the same isolated login directly and in explicit and inherited pools when the shared login is unavailable", async () => {
    const { host, repo, profile, bind, codex, create, run, finish } = await fixture("needs-login");
    const p = await profile("Solo");
    const pool = host.accountPools.create({
      executor: "codex",
      name: "One",
      members: [{ target: { kind: "isolated_profile", profileId: p.id } }],
    });
    const target = { kind: "account_pool" as const, poolId: pool.id, expectedRevision: pool.configRevision };
    expect((await run(create())).error?.code).toBe("executor_not_ready");
    const original = repo.accountPool(pool.id);
    prepareWork(host, create({ authBindingOverride: target }));
    expect(repo.accountPool(pool.id)).toEqual(original);
    expect(codex.sessions).toHaveLength(0);
    for (const authBindingOverride of [fixed(p), target]) {
      await finish(await run(create({ authBindingOverride })));
      expect(codex.sessions.at(-1)?.options.env?.CODEX_HOME).toBe(p.directory);
    }
    await finish(await run(create({ expectedDefault: bind({ kind: "account_pool", poolId: pool.id }) })));
    expect(codex.sessions.at(-1)?.options.env?.CODEX_HOME).toBe(p.directory);
    const before = repo.accountPool(pool.id)?.health;
    repo.write(() => repo.saveAgentProfile({ ...p, loginUnconfirmed: true }));
    expect((await run(create())).status).toBe("rejected");
    expect((await run(create({ authBindingOverride: fixed(p) }))).status).toBe("rejected");
    expect(repo.accountPool(pool.id)?.health).toEqual(before);
    expect(codex.sessions).toHaveLength(3);
  });

  it.each(["priority", "round_robin", "highest_headroom"] as const)(
    "dispatches concurrent %s admissions once each and forgets rolled-back claims",
    async (strategy) => {
      const { host, repo, codex, profile, create, run, finish } = await fixture();
      const a = await profile("A");
      const b = await profile("B");
      const pool = host.accountPools.create({
        executor: "codex",
        name: "Concurrent",
        strategy,
        members: [a, b].map((p) => ({ target: { kind: "isolated_profile", profileId: p.id } })),
      });
      const command = (text: string) =>
        create({ text, authBindingOverride: { kind: "account_pool", poolId: pool.id } });
      expect(() =>
        repo.write(() => {
          dispatchWork(host, command("rollback"), Date.now());
          throw new Error("rollback");
        }),
      ).toThrow("rollback");
      expect(repo.accountPool(pool.id)).toEqual(pool);
      const commands = ["one", "two", "three", "four"].map(command);
      const receipts = await Promise.all(commands.map((cmd) => run(cmd)));
      expect(receipts.map((result) => result.status)).toEqual(commands.map(() => "accepted"));
      await vi.waitFor(() => expect(codex.sessions.flatMap((session) => session.sent)).toHaveLength(4));
      for (const [index, result] of receipts.entries()) {
        const expected = strategy === "priority" ? 0 : index % 2;
        const id = result.result!.agentId!;
        const session = codex.sessions.find((s) => s.sent[0]?.text === commands[index]!.text);
        expect(session?.options.env?.CODEX_HOME).toBe([a, b][expected]!.directory);
        expect(repo.agent(id)?.poolLease?.memberId).toBe(pool.members[expected]!.id);
        expect(repo.latestTurn(id)?.accountAttempts).toMatchObject([
          { memberId: pool.members[expected]!.id, submitted: true },
        ]);
      }
      for (const result of receipts) await finish(result);
    },
  );

  it.each([
    ["round_robin", "send"],
    ["round_robin", "handoff"],
    ["highest_headroom", "send"],
    ["highest_headroom", "handoff"],
  ] as const)("includes an interleaved %s %s when admitting a new conversation", async (strategy, action) => {
    const { host, repo, codex, profile, bind, create, run, finish } = await fixture();
    const bProfile = await profile("B");
    const profiles = [await profile("A"), bProfile];
    const fromAgentId = await finish(await run(create({ authBindingOverride: fixed(bProfile) })));
    const pool = host.accountPools.create({
      executor: "codex",
      name: "Mixed",
      strategy,
      members: profiles.map((p) => ({ target: { kind: "isolated_profile", profileId: p.id } })),
    });
    bind({ kind: "account_pool", poolId: pool.id });
    const seed = await Promise.all([run(create()), run(create())]);
    await finish(seed[0]!);
    const agentId = await finish(seed[1]!);
    const resume: Command =
      action === "handoff"
        ? {
            type: "agent.handoff",
            commandId: randomUUID(),
            fromAgentId,
            targetAgentId: agentId,
            targetWorkspaceId: create().workspaceId,
            summary: "resume",
            files: [],
          }
        : {
            type: "agent.send",
            commandId: randomUUID(),
            agentId,
            text: "resume",
            mentions: [],
            mode: "queue",
          };
    const batch = await Promise.all([run(create({ text: "first" })), run(resume), run(create({ text: "last" }))]);
    expect(batch.map((result) => result.status)).toEqual(["accepted", "accepted", "accepted"]);
    const ids = batch.map((result) => result.result!.agentId!);
    await vi.waitFor(() => expect(codex.sessions.flatMap((session) => session.sent)).toHaveLength(6));
    const [a, b] = pool.members;
    expect(ids.map((id) => repo.agent(id)?.poolLease?.memberId)).toEqual([a!.id, b!.id, a!.id]);
    for (const [i, label] of ["first", "resume", "last"].entries()) {
      const session = codex.sessions.find((s) => s.sent.some((item) => item.text.includes(label)))!;
      expect(session.options.env?.CODEX_HOME).toBe(profiles[i % 2]!.directory);
      session.emit({ type: "turn.done", status: "completed", message: null });
    }
    await vi.waitFor(() => expect(ids.every((id) => repo.agent(id)?.state === "idle")).toBe(true));
  });

  it.each(["round_robin", "highest_headroom"] as const)(
    "retains the admitted %s member after a cancellation but rejects a changed pool before pinning",
    async (strategy) => {
      const { host, repo, codex, profile, bind, create } = await fixture();
      const profiles = [await profile("A"), await profile("B")];
      const pool = host.accountPools.create({
        executor: "codex",
        name: "Reservations",
        strategy,
        members: profiles.map((p) => ({ target: { kind: "isolated_profile", profileId: p.id } })),
      });
      bind({ kind: "account_pool", poolId: pool.id });
      const start = () => dispatchWork(host, create(), Date.now()).agentId;
      const [first, second] = repo.write(() => [start(), start()] as const);
      await host.runtime.stop(first);
      await vi.waitFor(() => expect(codex.sessions[0]?.sent).toHaveLength(1));
      expect(repo.latestTurn(first)?.status).toBe("interrupted");
      expect(repo.agent(first)?.poolLease).toBeFalsy();
      expect(repo.accountPool(pool.id)?.health?.[pool.members[0]!.id]?.lastUsedAt).toBeUndefined();
      expect(repo.agent(second)?.poolLease?.memberId).toBe(pool.members[1]!.id);
      expect(codex.sessions[0]?.options.env?.CODEX_HOME).toBe(profiles[1]!.directory);
      codex.sessions[0]!.emit({ type: "turn.done", status: "completed", message: null });
      await vi.waitFor(() => expect(repo.agent(second)?.state).toBe("idle"));
      const changed = repo.write(start);
      host.accountPools.update(pool.id, { members: pool.members.map((m, index) => ({ ...m, enabled: index !== 0 })) });
      await vi.waitFor(() => expect(repo.agent(changed)?.state).toBe("failed"));
      expect(repo.agent(changed)?.poolLease).toBeFalsy();
      expect(codex.sessions.flatMap((session) => session.sent)).toHaveLength(1);
    },
  );

  it("protects the active member across preview and commit but allows renaming and idle edits", async () => {
    const { host, repo, codex, profile, bind, create, run, finish } = await fixture();
    const profiles = [await profile("A"), await profile("B"), await profile("C")];
    const pool = host.accountPools.create({
      executor: "codex",
      name: "Team",
      members: profiles.slice(0, 2).map((p) => ({ target: { kind: "isolated_profile", profileId: p.id } })),
    });
    bind({ kind: "account_pool", poolId: pool.id });
    const replacement = {
      ...pool.members[0]!,
      target: { kind: "isolated_profile" as const, profileId: profiles[2]!.id },
    };
    const patch = { members: [replacement, pool.members[1]!] };
    expect(host.accountPools.prepareUpdate(pool, patch).members[0]).toEqual(replacement);
    const receipt = await run(create());
    const session = await codex.waitForSend(1);
    const agentId = receipt.result!.agentId!;
    const lease = repo.agent(agentId)!.poolLease!;
    const active = repo.accountPool(pool.id)!;
    for (const change of [patch, { members: [pool.members[1]!] }]) {
      const conflict = expect.objectContaining({ code: "account_referenced", status: 409 });
      expect(() => host.accountPools.prepareUpdate(active, change)).toThrow(conflict);
      expect(() => host.accountPools.update(pool.id, change)).toThrow(conflict);
      expect(repo.accountPool(pool.id)).toEqual(active);
    }
    session.emit({
      type: "permission.requested",
      requestId: "review",
      toolCallId: null,
      title: "Review change",
      detail: "Choose whether to continue",
      options: [{ id: "deny", label: "Deny", kind: "reject_once" }],
    });
    await vi.waitFor(() => expect(repo.agent(agentId)?.state).toBe("waiting"));
    const conflict = expect.objectContaining({ code: "account_referenced", status: 409 });
    expect(() => host.accountPools.update(pool.id, patch)).toThrow(conflict);
    expect(host.accountPools.update(pool.id, { name: "Renamed" }).name).toBe("Renamed");
    expect(session.sent).toHaveLength(1);
    await host.runtime.answer(agentId, "review", { kind: "permission", optionId: "deny" });
    const id = await finish(receipt);
    const turn = repo.latestTurn(id)!;
    repo.write(() => repo.saveTurn({ ...turn, status: "unknown" }));
    expect(() => host.accountPools.update(pool.id, patch)).toThrow(conflict);
    repo.write(() => repo.saveTurn(turn));
    expect(host.accountPools.update(pool.id, patch).members[0]).toEqual(replacement);
    expect(repo.agent(id)?.poolLease).toEqual(lease);
    expect(host.accountPools.selectMember(pool.id, { currentLease: lease })).toMatchObject({ kind: "exhausted" });
  });

  it("keeps a round-robin assignment when an inherited pool is selected explicitly", async () => {
    const { host, repo, profile, bind, create, run, finish } = await fixture();
    const profiles = [await profile("A"), await profile("B")];
    const pool = host.accountPools.create({
      executor: "codex",
      name: "Rotation",
      strategy: "round_robin",
      members: profiles.map((p) => ({ target: { kind: "isolated_profile", profileId: p.id } })),
    });
    const target = { kind: "account_pool" as const, poolId: pool.id };
    bind(target);
    const first = await finish(await run(create()));
    const lease = repo.agent(first)!.poolLease;
    expect(lease?.memberId).toBe(pool.members[0]!.id);
    const result = await run(
      Command.parse({
        type: "agent.configure",
        commandId: randomUUID(),
        agentId: first,
        model: null,
        effort: null,
        permissionMode: "ask",
        authBindingOverride: target,
      }),
    );
    expect(result.status).toBe("accepted");
    expect(repo.agent(first)?.poolLease).toEqual(lease);
    expect(repo.agent(first)?.accountTransfer).toBeNull();
    const next = await finish(await run(create()));
    expect(repo.agent(next)?.poolLease?.memberId).toBe(pool.members[1]!.id);
  });

  it("retains rotation across cooldown clearing and refuses a disabled member's existing lease", async () => {
    const { host, repo, codex, profile, bind, create, run, finish } = await fixture();
    const profiles = [await profile("A"), await profile("B")];
    const pool = host.accountPools.create({
      executor: "codex",
      name: "Rotation",
      strategy: "round_robin",
      members: profiles.map((p) => ({ target: { kind: "isolated_profile", profileId: p.id } })),
    });
    bind({ kind: "account_pool", poolId: pool.id });
    const first = await finish(await run(create()));
    const second = await finish(await run(create()));
    const a = pool.members[0]!.id;
    const b = pool.members[1]!.id;
    const before = repo.accountPool(pool.id)!;
    expect(repo.agent(first)?.poolLease?.memberId).toBe(a);
    expect(repo.agent(second)?.poolLease?.memberId).toBe(b);
    host.accountPools.recordFailure(pool.id, b, { code: "rate_limited", retryAfterSec: 600 });
    const cleared = host.accountPools.clearCooldown(pool.id, b);
    expect(cleared.health?.[b]).toMatchObject({
      status: "cooling_down",
      cooldownUntil: null,
      lastErrorCode: "recheck_pending",
      lastUsedAt: before.health?.[b]?.lastUsedAt,
    });
    expect(host.accountPools.plan(cleared).eligible.map((c) => c.member.id)).toEqual([a]);
    const account = profiles[1]!.lastAccountSummary!;
    codex.auth = {
      canVerifyProfileIdentity: true,
      probeProfile: async () => ({
        state: "authenticated",
        account: { ...account, rateLimits: { ...account.rateLimits!, updatedAt: Date.now() } },
      }),
    };
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(cleared.health![b]!.lastRateLimitedAt!));
    const checked = await host.accountPools.probeAll(pool.id, undefined, {
      memberId: b,
      expectedRevision: pool.configRevision,
    });
    expect(checked.health?.[b]).toMatchObject({ status: "healthy", lastUsedAt: before.health?.[b]?.lastUsedAt });
    const leased = repo.agent(second)!;
    const fresh = { ...leased, id: "preview", poolLease: null };
    for (let i = 0; i < 3; i++) {
      expect(host.runtime.previewPoolMember(fresh, pool.id)).toMatchObject({ member: { id: a }, sticky: false });
      expect(host.runtime.previewPoolMember(leased, pool.id)).toMatchObject({ member: { id: b }, sticky: true });
    }
    expect(repo.accountPool(pool.id)).toEqual(checked);
    expect(repo.agent(second)?.poolLease).toEqual(leased.poolLease);
    const third = await finish(await run(create()));
    expect(repo.agent(third)?.poolLease?.memberId).toBe(a);
    host.accountPools.update(pool.id, {
      members: pool.members.map((m) => ({ ...m, enabled: m.id !== b })),
    });
    const result = await run({
      type: "agent.send",
      commandId: randomUUID(),
      agentId: second,
      text: "keep on hold",
      mentions: [],
      mode: "queue",
    });
    expect(result).toMatchObject({
      status: "rejected",
      error: { code: "account_changed" },
      result: { poolId: pool.id, reasons: "disabled" },
    });
    expect(repo.agent(second)?.poolLease).toEqual(leased.poolLease);
    expect(codex.sessions.flatMap((session) => session.sent)).toHaveLength(3);
  });

  it("accepts creation of the selected first lease and rejects a different target or shared login", async () => {
    const { host, repo, create, run, finish, profile } = await fixture("ready", true);
    const agentId = await finish(await run(create()));
    const isolated = await profile("Solo");
    for (const member of [{ kind: "isolated_profile", profileId: isolated.id }, { kind: "native_default" }] as const) {
      const pool = host.accountPools.create({ executor: "codex", name: member.kind, members: [{ target: member }] });
      const authBindingOverride = {
        kind: "account_pool" as const,
        poolId: pool.id,
        expectedRevision: pool.configRevision,
      };
      const child = {
        ...repo.agent(agentId)!,
        id: "new-child",
        accountHistory: undefined,
        authBindingOverride,
        poolLease: null,
        nativeRef: null,
      };
      const { accountAdmission } = admitAccount(host, child, create({ authBindingOverride }), Date.now(), null);
      const selection = host.runtime.previewPoolMember(child, pool.id);
      if (selection?.kind !== "selected") throw new Error("No test member");
      const lease = {
        poolId: pool.id,
        memberId: selection.member.id,
        targetKey: selection.targetKey,
        revision: selection.revision,
        pinnedAt: Date.now(),
        switchCount: 0,
      };
      const pinned = { ...child, poolLease: lease };
      const launch = host.authResolver.resolveForAgent(pinned, null);
      const check = (patch: Partial<typeof lease> = {}) =>
        verifyAccountAdmission(
          repo,
          host.executors,
          { ...pinned, poolLease: { ...lease, ...patch } },
          launch,
          accountAdmission,
        );
      expect(check()).toBe(true);
      expect(check({ pinnedAt: lease.pinnedAt + 1, switchCount: 4 })).toBe(true);
      expect(check({ memberId: "other" })).toBe(false);
      expect(check({ revision: "stale" })).toBe(false);
      expect(check({ targetKey: "other" })).toBe(false);
      const info = host.executors.info("codex")!;
      const read = vi
        .spyOn(host.executors, "info")
        .mockReturnValue({ ...info, auth: handoffAccount("codex", "other").auth });
      expect(check()).toBe(member.kind === "isolated_profile");
      read.mockRestore();
    }
  });

  it("keeps an upgraded pool conversation intact when its previous login cannot be established", async () => {
    const { host, repo, profile, bind, codex, create, run, finish } = await fixture();
    const member = await profile("One");
    const pool = host.accountPools.create({
      executor: "codex",
      name: "Workspace",
      members: [{ target: { kind: "isolated_profile", profileId: member.id } }],
    });
    const expectedDefault = bind({ kind: "account_pool", poolId: pool.id });
    const agentId = await finish(await run(create({ expectedDefault })));
    const previous = repo.agent(agentId)!;
    const original = repo.turns(agentId)[0]!;
    expect(previous.poolLease?.poolId).toBe(pool.id);
    repo.write(() => {
      repo.saveAgent({
        ...previous,
        poolLease: { ...previous.poolLease!, revision: undefined },
        accountHistory: undefined,
      });
      repo.saveTurn({ ...original, accountAttempts: undefined, nativeDispatched: undefined });
    });
    const lease = repo.agent(agentId)!.poolLease;
    const turns = repo.turns(agentId);
    expect(host.executors.info("codex")?.readiness.status).toBe("ready");
    expect(host.runtime.scheduledAccountNeedsReview(agentId)).toBe(true);
    const send = {
      type: "agent.send",
      commandId: randomUUID(),
      agentId,
      text: "keep draft",
      mentions: [],
      mode: "queue",
    } satisfies Command;
    const result = await run(send);
    expect(result.status).toBe("rejected");
    expect(result.error?.code).toBe("handoff_blocked");
    expect(await run(send)).toEqual(result);
    expect(repo.agent(agentId)!.poolLease).toEqual(lease);
    expect(repo.turns(agentId)).toEqual(turns);
    expect(codex.sessions.flatMap((session) => session.sent)).toHaveLength(1);
    await finish(await run(create({ expectedDefault, text: "new conversation" })));
    expect(codex.sessions.flatMap((session) => session.sent)).toHaveLength(2);
  });

  it("never bypasses a missing executor", async () => {
    const { codex, create, run, profile } = await fixture("not-installed");
    const result = await run(create({ authBindingOverride: fixed(await profile("Solo")) }));
    expect(result.error?.code).toBe("executor_not_ready");
    expect(codex.sessions).toHaveLength(0);
  });

  it("requires a verified isolated login even when shared authentication is ready", async () => {
    const { host, repo, codex, profile, create, run, finish, bind } = await fixture("ready", true);
    const empty = await host.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Unconfirmed",
      cloneBaseConfig: false,
    });
    expect(empty.lastAccountSummary).toBeNull();
    const authBindingOverride = fixed(empty);
    expect((await run(create({ authBindingOverride }))).error?.code).toBe("account_changed");
    expect(() =>
      host.authResolver.resolveForTarget(
        {
          executor: "codex",
          workspaceId: create().workspaceId,
          authBindingOverride,
        },
        null,
      ),
    ).toThrow(/isolated account/);
    bind({ kind: "isolated_profile", profileId: empty.id });
    expect((await run(create())).error?.code).toBe("account_changed");
    expect(codex.sessions).toHaveLength(0);
    const parent = await profile("Verified");
    const parentId = await finish(await run(create({ authBindingOverride: fixed(parent) })));
    repo.write(() => repo.saveAgentProfile({ ...parent, lastAccountSummary: null }));
    expect((await run(create({ parentId }))).error?.code).toBe("account_changed");
    expect(
      (
        await run({
          type: "agent.handoff",
          commandId: randomUUID(),
          fromAgentId: parentId,
          targetWorkspaceId: create().workspaceId,
          summary: "Do not deliver",
          files: [],
        })
      ).error?.code,
    ).toBe("account_changed");
    expect(codex.sessions).toHaveLength(1);
    expect(codex.sessions[0]?.sent).toHaveLength(1);
  });

  it("launches both handoff and delegation on a verified inherited login when shared login is missing", async () => {
    const { codex, profile, create, run, finish } = await fixture("needs-login");
    const isolated = await profile("Independent");
    const fromAgentId = await finish(await run(create({ authBindingOverride: fixed(isolated) })));
    const targetWorkspaceId = create().workspaceId;
    await finish(
      await run({
        type: "agent.handoff",
        commandId: randomUUID(),
        fromAgentId,
        targetWorkspaceId,
        summary: "Continue independently",
        files: [],
      }),
    );
    const delegated = await run({
      type: "agent.delegate",
      commandId: randomUUID(),
      fromAgentId,
      targetWorkspaceId,
      title: "Review",
      permissionMode: "read-only",
      gate: "auto",
      model: null,
      effort: null,
      dependsOn: [],
      mentions: [],
      context: {
        objective: "Review changes",
        constraints: ["Stay local"],
        background: "",
        refs: [],
        decisions: [],
        acceptanceCriteria: [],
      },
    });
    expect(delegated.status, delegated.error?.message).toBe("accepted");
    const worker = await codex.waitForSend(3);
    expect(worker.sent[0]?.text).toContain("Stay local");
    expect(codex.sessions[1]?.sent[0]?.text).toContain("Continue independently");
    expect(codex.sessions.map((session) => session.options.env?.CODEX_HOME)).toEqual(Array(3).fill(isolated.directory));
  });

  it("blocks conflicting shared accounts without invalidating an independent login", async () => {
    const { host, codex, create, profile, run, finish } = await fixture("ready", true);
    const isolated = await profile("Solo");
    const info = host.executors.info("codex")!;
    const auth = handoffAccount("codex").auth;
    auth.accounts.push({ ...auth.accounts[0]!, id: "second-active" });
    vi.spyOn(host.executors, "info").mockReturnValue({ ...info, auth });
    expect((await run(create())).error?.code).toBe("account_changed");
    expect(codex.sessions).toHaveLength(0);
    await finish(await run(create({ authBindingOverride: fixed(isolated) })));
    expect(codex.sessions[0]?.options.env?.CODEX_HOME).toBe(isolated.directory);
  });

  it("keeps the accepted receipt but stops before send if the default changes during session startup", async () => {
    const { codex, repo, run, create, bind, profile } = await fixture();
    const a = await profile("A");
    const b = await profile("B");
    const expectedDefault = bind({ kind: "isolated_profile", profileId: a.id });
    const start = codex.start;
    vi.spyOn(codex, "start").mockImplementationOnce(async (options) => {
      const session = await start(options);
      bind({ kind: "isolated_profile", profileId: b.id });
      return session;
    });
    const receipt = await run(create({ expectedDefault, text: "DO_NOT_DELIVER" }));
    expect(receipt.status).toBe("accepted");
    const id = receipt.result!.agentId!;
    await vi.waitFor(() => expect(repo.turns(id).at(-1)?.status).toBe("failed"));
    expect(codex.sessions.flatMap((session) => session.sent)).toEqual([]);
    expect(repo.receipt(receipt.commandId)).toEqual(receipt);
    expect(repo.items(id)).toContainEqual(expect.objectContaining({ kind: "user_message", text: "DO_NOT_DELIVER" }));
    expect(repo.turns(id)[0]?.nativeDispatched).toBe(false);
    expect(repo.agent(id)?.nativeRef).toBeNull();
    expect(repo.agent(id)?.nativeSessions).toContainEqual(
      expect.objectContaining({ nativeId: codex.sessions[0]?.nativeRef()?.nativeId, resumable: false }),
    );
    expect(codex.sessions[0]?.closed).toBe(true);

    const selection = await run({
      type: "agent.configure",
      commandId: randomUUID(),
      agentId: id,
      model: null,
      effort: null,
      permissionMode: "ask",
      authBindingOverride: fixed(a),
    });
    expect(selection.status).toBe("accepted");
    expect(codex.sessions.flatMap((session) => session.sent)).toEqual([]);
    const sent = await run({
      type: "agent.send",
      commandId: randomUUID(),
      agentId: id,
      text: "Reviewed input",
      mentions: [],
      mode: "queue",
    });
    expect(sent.status).toBe("accepted");
    await vi.waitFor(() => expect(codex.sessions.flatMap((s) => s.sent)).toHaveLength(1));
    const second = codex.sessions.at(-1)!;
    expect(second.options.env?.CODEX_HOME).toBe(a.directory);
    expect(second.resumedFrom).toBeNull();
    expect(second.sent[0]?.text).toContain("Reviewed input");
    expect(JSON.stringify(second.sent)).not.toContain("DO_NOT_DELIVER");
    expect(repo.agent(id)?.accountHistory?.reference).toBe(a.id);
    expect(repo.receipt(receipt.commandId)).toEqual(receipt);
    second.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(repo.agent(id)?.state).toBe("idle"));
  });
});

describe("carried first message", () => {
  it.each([false, true])(
    "checks every earlier contributor before B fails over to C (A allowed = %s)",
    async (allowA) => {
      const { host, repo, codex, create, profile, run, finish } = await fixture();
      const a = await profile("A"),
        b = await profile("B"),
        c = await profile("C");
      const workspaceId = create().workspaceId;
      const grant = (p: AgentProfile) => ({
        targetKey: `profile:${p.id}`,
        revision: p.configRevision!,
        categories: ["conversation" as const, "tools" as const],
      });
      const policy = {
        scope: { kind: "workspace" as const, workspaceId },
        allowUnknownQuota: false,
        paidFallbacks: [],
        contextTransfer: (allowA ? [a, b, c] : [b, c]).map(grant),
      };
      const pool = host.accountPools.create({
        executor: "codex",
        name: "Three verified owners",
        policy,
        autoSwitchOnRateLimit: true,
        members: [a, b, c].map((p, priority) => ({
          target: { kind: "isolated_profile" as const, profileId: p.id },
          priority,
        })),
      });
      const initial = await run(
        create({
          text: "MARKER_FROM_A",
          authBindingOverride: { kind: "account_pool", poolId: pool.id },
        }),
      );
      expect(initial.status, initial.error?.message).toBe("accepted");
      const first = await codex.waitForSend(1);
      first.emit({
        type: "tool.started",
        callId: "lookup",
        toolKind: "read",
        title: "Review A",
        input: {},
        locations: [],
      });
      first.emit({
        type: "tool.done",
        callId: "lookup",
        status: "completed",
        output: "A_TOOL_RESULT",
        exitCode: 0,
        diffs: null,
      });
      const agentId = await finish(initial);
      const [source, second, third] = pool.members;
      const staged = await run({
        type: "agent.switchAccount",
        commandId: randomUUID(),
        agentId,
        poolId: pool.id,
        memberId: second!.id,
        transferConsent: {
          fromMemberId: source!.id,
          fromRevision: a.configRevision!,
          toRevision: b.configRevision!,
          poolRevision: pool.configRevision!,
        },
      });
      expect(staged.status, staged.error?.message).toBe("accepted");
      const send = {
        type: "agent.send" as const,
        agentId,
        mode: "queue" as const,
        text: "Continue on B",
        mentions: [],
      };
      const review = await run({ ...send, commandId: randomUUID() });
      expect(review.error?.code).toBe("handoff_confirmation_required");
      await finish(
        await run({
          ...send,
          commandId: review.result!.confirmCommandId!,
          accountTransferConsent: { reviewCommandId: review.commandId },
        }),
      );
      const onB = repo.agent(agentId)!;
      expect(onB.accountHistory?.reference).toBe(b.id);
      expect(codex.sessions[1]?.sent[0]?.text).toContain("MARKER_FROM_A");
      const onC = {
        ...onB,
        poolLease: {
          poolId: pool.id,
          memberId: third!.id,
          targetKey: grant(c).targetKey,
          revision: c.configRevision!,
          pinnedAt: Date.now(),
        },
      };
      const launch = host.authResolver.resolveForAgent(onC, null);
      expect(launch.accountRoute?.reference).toBe(c.id);
      const allowed = () => verifyAccountAdmission(repo, host.executors, onC, launch);
      expect(allowed()).toBe(allowA);
      const lookup = vi.spyOn(repo, "accountPool");
      for (const contextTransfer of [
        [{ ...grant(a), revision: "obsolete" }, grant(b), grant(c)],
        [{ ...grant(a), categories: ["conversation" as const] }, grant(b), grant(c)],
        [grant(a), grant(b), { ...grant(c), categories: ["conversation" as const] }],
      ]) {
        lookup.mockReturnValue({ ...pool, policy: { ...policy, contextTransfer } });
        expect(allowed()).toBe(false);
      }
      lookup.mockReturnValue({
        ...pool,
        policy: {
          ...policy,
          scope: { kind: "workspace", workspaceId: "other" },
          contextTransfer: [a, b, c].map(grant),
        },
      });
      expect(allowed()).toBe(false);
      lookup.mockRestore();
      host.accountPools.recordFailure(pool.id, source!.id, { code: "rate_limited", retryAfterSec: 3600 });
      const next = await run({ ...send, commandId: randomUUID(), text: "Retry on the remaining member" });
      expect(next.status, next.error?.message).toBe("accepted");
      await vi.waitFor(() =>
        expect(codex.sessions.at(-1)?.sent.at(-1)?.text).toContain("Retry on the remaining member"),
      );
      const current = codex.sessions.at(-1)!;
      expect(current.options.env?.CODEX_HOME).toBe(b.directory);
      const priorLease = repo.agent(agentId)?.poolLease;
      expect(priorLease?.memberId).toBe(second!.id);
      current.emit({ type: "error", code: "rate_limited", message: "429 Account rate limit", retryable: true });
      if (allowA) {
        await vi.waitFor(() => expect(codex.sessions.at(-1)?.options.env?.CODEX_HOME).toBe(c.directory));
        const last = codex.sessions.at(-1)!;
        expect(last.options.env?.CODEX_HOME).toBe(c.directory);
        expect(last.sent[0]?.text).toContain("MARKER_FROM_A");
      } else {
        await vi.waitFor(() => expect(repo.latestTurn(agentId)?.status).not.toBe("running"));
        expect(repo.agent(agentId)?.poolLease).toEqual(priorLease);
        expect(repo.pendingCarriedContext(agentId)).toBeFalsy();
        expect(repo.agent(agentId)?.accountHistory?.reference).toBe(b.id);
        expect(codex.sessions.filter((s) => s.options.env?.CODEX_HOME === c.directory)).toHaveLength(0);
      }
    },
  );

  it("binds a single confirming ID to the operator, cutoff, draft, materials and actual same-organization target", async () => {
    const { repo, codex, profile, create, run, finish } = await fixture();
    const a = await profile("A"),
      b = await profile("B");
    const sourceAgentId = await finish(await run(create({ authBindingOverride: fixed(a), text: "ORIGIN_239" })));
    const upToTurnId = repo.turns(sourceAgentId).at(-1)!.id;
    const user = repo.items(sourceAgentId).find((item) => item.kind === "user_message");
    if (!user) throw new Error("Source prompt was not recorded");
    repo.write(() => {
      repo.saveItem({
        ...user,
        attachments: [
          {
            id: "att-1001",
            name: "PRIVATE_153.txt",
            kind: "file",
            mime: "text/plain",
            size: 10,
            sha256: "a".repeat(64),
          },
        ],
      });
      repo.saveItem({
        kind: "tool_call",
        id: "tool1",
        agentId: sourceAgentId,
        turnId: upToTurnId,
        order: 4,
        createdAt: Date.now(),
        callId: "call1",
        toolKind: "execute",
        title: "Check",
        input: {},
        output: "TOOL_862",
        status: "failed",
        exitCode: 1,
        locations: [],
        diffs: [],
      });
    });
    const following = await run({
      type: "agent.send",
      commandId: randomUUID(),
      agentId: sourceAgentId,
      text: "LATER_927",
      mode: "queue",
      mentions: [],
    });
    expect(following.status).toBe("accepted");
    const next = await codex.waitForSend(1, 2);
    next.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(repo.agent(sourceAgentId)?.state).toBe("idle"));
    const draft = create({
      authBindingOverride: fixed(b),
      text: "REVIEW_152",
      carriedContext: { sourceAgentId, upToTurnId, preset: "standard" },
    });
    const review = async () => {
      const request = { ...draft, commandId: randomUUID() };
      const result = await run(request);
      expect(result.error?.code).toBe("handoff_confirmation_required");
      expect(JSON.stringify(result)).not.toMatch(/ORIGIN_239|REVIEW_152|PRIVATE_153|TOOL_862/);
      return {
        ...draft,
        commandId: result.result!.confirmCommandId!,
        carriedContextConsent: { reviewCommandId: request.commandId },
      };
    };
    expect(Command.safeParse({ ...draft, transferConsent: { from: "unrelated" } }).success).toBe(false);
    expect(
      (
        await run({
          ...draft,
          commandId: randomUUID(),
          carriedContextConsent: { reviewCommandId: following.commandId },
        })
      ).status,
    ).toBe("rejected");
    const wrongCutoff = await review();
    expect(
      (
        await run({
          ...wrongCutoff,
          carriedContext: { ...draft.carriedContext, sourceAgentId, upToTurnId: following.result!.turnId! },
        })
      ).status,
    ).toBe("rejected");
    expect((await run(await review(), "another-device")).status).toBe("rejected");
    expect((await run({ ...(await review()), text: "changed" })).error?.code).toBe("account_changed");
    expect(
      (await run({ ...(await review()), carriedContext: { sourceAgentId, markdownOverride: "expanded" } })).status,
    ).toBe("rejected");
    expect((await run({ ...(await review()), carriedContext: { sourceAgentId, preset: "full" } })).status).toBe(
      "rejected",
    );
    expect((await run({ ...(await review()), authBindingOverride: fixed(a) })).status).toBe("rejected");
    const authorized = await review();
    expect((await run({ ...authorized, commandId: randomUUID() })).status).toBe("rejected");
    expect(codex.sessions).toHaveLength(1);
    const [first, replay] = await Promise.all([run(authorized), run(authorized)]);
    expect(replay).toEqual(first);
    await finish(first);
    expect(codex.sessions).toHaveLength(2);
    expect(codex.sessions[1]?.sent[0]?.text).toContain("ORIGIN_239");
    expect(codex.sessions[1]?.sent[0]?.text).toContain("PRIVATE_153");
    expect(codex.sessions[1]?.sent[0]?.text).toContain("TOOL_862");
    expect(codex.sessions[1]?.sent[0]?.text).not.toContain("LATER_927");
    expect(codex.sessions[1]?.options.env?.CODEX_HOME).toBe(b.directory);
    expect(codex.sessions[1]?.resumedFrom).toBeNull();
    expect((await run({ ...authorized, commandId: randomUUID() })).status).toBe("rejected");
    const stale = await review();
    repo.write(() => repo.saveAgentProfile({ ...b, configRevision: "rotated" }));
    expect((await run(stale)).error?.code).toBe("account_changed");
    expect(codex.sessions).toHaveLength(2);
  });

  it("rechecks the source, exact snapshot and destination before launch, including after a restart", async () => {
    const { host, repo, run, finish, create, profile, codex } = await fixture();
    const a = await profile("Current");
    const b = await profile("Next");
    const sourceAgentId = await finish(await run(create({ authBindingOverride: fixed(a) })));
    const request = create({ authBindingOverride: fixed(b), carriedContext: { sourceAgentId } });
    const review = await run(request);
    const source = repo.agent(sourceAgentId)!;
    const child = {
      ...source,
      id: "new-chat",
      authBindingOverride: fixed(b),
      accountHistory: undefined,
      nativeRef: null,
    };
    const command = {
      ...request,
      commandId: review.result!.confirmCommandId!,
      carriedContextConsent: { reviewCommandId: request.commandId },
    };
    repo.write(() => repo.bindReceipt(command.commandId, "local-operator", "fixture"));
    const { accountAdmission, bundle } = admitAccount(host, child, command, review.at + 1, null);
    expect(() => admitAccount(host, child, command, review.at + 300_000, null)).toThrow(/changed/);
    expect(() => admitAccount(host, child, command, review.at + 1, null, { origin: "schedule" })).toThrow(/verify/);
    if (!bundle) throw new Error("Missing history");
    const pending = vi.spyOn(repo, "pendingCarriedContext").mockReturnValue({
      id: "pending",
      agentId: child.id,
      turnId: "zero",
      order: 0,
      createdAt: Date.now(),
      kind: "carried_context",
      bundle,
      reason: "handoff",
      deliveryStatus: "pending",
      injectedTurnId: null,
    });
    const launch = host.authResolver.resolveForAgent(child, null);
    const check = () => verifyAccountAdmission(repo, host.executors, child, launch, accountAdmission);
    expect(check()).toBe(true);
    expect(verifyAccountAdmission(repo, host.executors, child, launch)).toBe(false);
    const snapshot = repo.pendingCarriedContext(child.id)!;
    pending.mockReturnValueOnce({ ...snapshot, bundle: { ...bundle, markdown: "changed" } });
    expect(check()).toBe(false);
    repo.write(() => repo.saveAgent({ ...source, archived: true }));
    expect(check()).toBe(false);
    repo.write(() => {
      repo.saveAgent(source);
      repo.saveAgentProfile({ ...b, configRevision: "changed" });
    });
    expect(check()).toBe(false);
    expect(codex.sessions).toHaveLength(1);
  });

  it.each(["ready", "needs-login"] as const)(
    "stops a rate-limited native pin when the executor is %s",
    async (status) => {
      const { host, codex, run, create } = await fixture(status, true);
      const info = host.executors.info("codex")!;
      const auth = handoffAccount("codex").auth;
      const account = auth.accounts[0]!;
      const pin = {
        kind: "native_account" as const,
        accountId: account.id,
        provider: account.provider,
        organizationId: account.organizationId,
        workspaceAccountId: account.workspaceAccountId,
      };
      const command = create({ authBindingOverride: pin });
      const discovery = vi.spyOn(host.executors, "info");
      for (const limited of [
        { ...account, status: "rate_limited" as const, rateLimits: null },
        {
          ...account,
          status: "rate_limited" as const,
          rateLimits: { ...account.rateLimits!, spendControlReached: true },
        },
        { ...account, rateLimits: { ...account.rateLimits!, ordinaryUsageAllowed: false } },
      ]) {
        discovery.mockReturnValue({ ...info, auth: { ...auth, canPinAccount: true, accounts: [limited] } });
        expect(await run({ ...command, commandId: randomUUID() })).toMatchObject({
          status: "rejected",
          error: { code: "executor_not_ready" },
        });
        expect(() => host.authResolver.resolveForTarget(command, null)).toThrow(
          expect.objectContaining({ code: "rate_limited" }),
        );
        expect(codex.sessions).toHaveLength(0);
      }
    },
  );

  it.each(["unsupported", "ambiguous", "other workspace", "unstable"] as const)(
    "refuses a %s native pin before creating a turn even when the executor is ready",
    async (reason) => {
      const { host, codex, run, create } = await fixture("ready", true);
      const info = host.executors.info("codex")!;
      const auth = handoffAccount("codex").auth;
      const account = auth.accounts[0]!;
      const pin = {
        kind: "native_account" as const,
        provider: account.provider,
        accountId: account.id,
        organizationId: account.organizationId,
        workspaceAccountId: reason === "other workspace" ? "other" : account.workspaceAccountId,
      };
      const accounts =
        reason === "ambiguous" ? [account, account] : [{ ...account, stableIdentity: reason !== "unstable" }];
      vi.spyOn(host.executors, "info").mockReturnValue({
        ...info,
        auth: { ...auth, canPinAccount: reason !== "unsupported", accounts },
      });
      const command = create({ authBindingOverride: pin });
      const result = await run(command);
      expect(result).toMatchObject({ status: "rejected", error: { code: "account_changed" } });
      expect(result.result?.agentId).toBeUndefined();
      expect(() => host.authResolver.resolveForTarget(command, null)).toThrow(/Cannot pin/);
      expect(codex.sessions).toHaveLength(0);
    },
  );

  it("requires a verified independent pin when the shared login is unavailable", async () => {
    const { codex, run, finish, create } = await fixture("needs-login", true);
    const pin = {
      kind: "native_account" as const,
      provider: "example",
      accountId: "member-1",
      organizationId: "org-1",
      workspaceAccountId: "workspace-1",
    };
    expect((await run(create())).status).toBe("rejected");
    expect((await run(create({ authBindingOverride: { ...pin, workspaceAccountId: "other" } }))).status).toBe(
      "rejected",
    );
    await finish(await run(create({ authBindingOverride: pin })));
    expect(codex.sessions).toHaveLength(1);
    expect(codex.sessions[0]?.options.env?.FIXTURE_PIN).toBe(pin.accountId);
  });

  it("applies global denials to the selected profile without blocking a different account", async () => {
    const { host, repo, codex, profile, run, finish, create } = await fixture();
    const selected = await profile("A");
    const other = await profile("B");
    const summary = selected.lastAccountSummary!;
    const command = create({ authBindingOverride: fixed(selected), model: "gpt-5.3-codex-spark" });
    for (const denial of [{ ordinaryUsageAllowed: false }, { spendControlReached: true }]) {
      repo.write(() =>
        repo.saveAgentProfile({
          ...selected,
          lastAccountSummary: { ...summary, rateLimits: { ...summary.rateLimits!, ...denial } },
        }),
      );
      const receipt = await run({ ...command, commandId: randomUUID() });
      expect(receipt).toMatchObject({ status: "rejected", error: { code: "executor_not_ready" } });
      expect(() => host.authResolver.resolveForTarget(command, null)).toThrow(
        expect.objectContaining({ code: "rate_limited" }),
      );
      expect(codex.sessions).toHaveLength(0);
    }
    await finish(await run(create({ authBindingOverride: fixed(other) })));
    expect(codex.sessions).toHaveLength(1);
    expect(codex.sessions[0]?.options.env?.CODEX_HOME).toBe(other.directory);
  });

  it("matches a verified pinned account to the same shared login and rejects a different workspace", async () => {
    const { host, repo, codex, run, finish, create } = await fixture("ready", true);
    const pin = {
      kind: "native_account" as const,
      provider: "example",
      accountId: "member-1",
      organizationId: "org-1",
      workspaceAccountId: "workspace-1",
    };
    const sourceAgentId = await finish(await run(create({ authBindingOverride: pin, text: "ONLY_PIN" })));
    expect(codex.sessions[0]?.options.env?.FIXTURE_PIN).toBe(pin.accountId);
    const delivered = await finish(await run(create({ carriedContext: { sourceAgentId } })));
    expect(repo.agent(delivered)?.accountHistory?.subject).not.toEqual(
      repo.agent(sourceAgentId)?.accountHistory?.subject,
    );
    expect(codex.sessions[1]?.sent[0]?.text).toContain("ONLY_PIN");
    const info = host.executors.info("codex")!;
    vi.spyOn(host.executors, "info").mockReturnValue({
      ...info,
      auth: { ...handoffAccount("codex", "workspace-2").auth, canPinAccount: true },
    });
    expect((await run(create({ carriedContext: { sourceAgentId } }))).error?.code).toBe("handoff_blocked");
    expect(codex.sessions).toHaveLength(2);
  });

  it("checks again after the prewarm wait and before the native fork RPC", async () => {
    const { host, repo, run, finish, create, profile, nativeFork } = await fixture();
    const p = await profile("Before");
    const agentId = await finish(await run(create({ authBindingOverride: fixed(p) })));
    const rpc = vi.fn();
    vi.spyOn(host.runtime, "tryWarmFork").mockImplementation(async (...args) => {
      await Promise.resolve();
      repo.write(() => repo.saveAgentProfile({ ...p, loginUnconfirmed: true }));
      const recheck = (args as unknown[])[3];
      if (typeof recheck === "function") recheck();
      rpc();
      return null;
    });
    const result = await run({ type: "agent.fork", commandId: randomUUID(), agentId, mode: "native" });
    expect(result.status).toBe("rejected");
    expect(rpc).not.toHaveBeenCalled();
    expect(nativeFork).not.toHaveBeenCalled();
    expect(repo.agents().some((agent) => agent.forkOf === agentId)).toBe(false);
  });

  it("allows a verified native fork, a cross-executor context fork and a switch back to the owning session", async () => {
    const { repo, run, finish, codex, claude, create, nativeFork } = await fixture("ready", true);
    const agentId = await finish(await run(create({ text: "FIRST_MARKER" })));
    const initial = repo.agent(agentId)!;
    expect(initial.accountHistory).toEqual(handoffAccount("codex").accountHistory);
    nativeFork.mockImplementationOnce((_ref, options) => codex.start(options));
    const native = await run({ type: "agent.fork", commandId: randomUUID(), agentId, mode: "native" });
    expect(native.status, native.error?.message).toBe("accepted");
    expect(nativeFork).toHaveBeenCalledOnce();
    expect(repo.agent(native.result!.agentId!)?.accountHistory).toEqual(initial.accountHistory);
    const context = await run({ type: "agent.fork", commandId: randomUUID(), agentId, targetExecutor: "claude" });
    expect(context.result?.strategy).toBe("context_carry");
    expect(repo.pendingCarriedContext(context.result!.agentId!)?.bundle.markdown).toContain("FIRST_MARKER");
    const swap = (executor: string) =>
      run({ type: "agent.switchExecutor", commandId: randomUUID(), agentId, executor });
    const send = (text: string) =>
      run({ type: "agent.send", commandId: randomUUID(), agentId, text, mentions: [], mode: "queue" });
    expect((await swap("claude")).status).toBe("accepted");
    expect(claude.sessions).toHaveLength(0);
    expect((await send("SECOND_MARKER")).status).toBe("accepted");
    const other = await claude.waitForSend(1);
    expect(other.sent[0]?.text).toContain("FIRST_MARKER");
    other.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(repo.agent(agentId)?.state).toBe("idle"));
    expect((await swap("codex")).result?.mode).toBe("resume_delta");
    expect((await send("back")).status).toBe("accepted");
    const resumed = await codex.waitForSend(3);
    expect(resumed.resumedFrom).toEqual(initial.nativeRef);
    expect(resumed.sent[0]?.text).toContain("SECOND_MARKER");
    resumed.emit({ type: "turn.done", status: "completed", message: null });
  });

  it.each(["pre_send", "fresh"] as const)(
    "permits a %s switch on an empty conversation without carrying a session",
    async (mode) => {
      const { repo, create, run, finish, claude } = await fixture();
      const prior = await finish(await run(create()));
      const agentId = "empty";
      repo.write(() =>
        repo.saveAgent({
          ...repo.agent(prior)!,
          id: agentId,
          nativeRef: mode === "fresh" ? { executor: "codex", nativeId: "empty-prewarmed" } : null,
          nativeSessions: [],
          accountHistory: undefined,
          forkOf: null,
          poolLease: null,
        }),
      );
      const result = await run({ type: "agent.switchExecutor", commandId: randomUUID(), agentId, executor: "claude" });
      expect(result.result?.mode).toBe(mode);
      const sent = await run({
        type: "agent.send",
        commandId: randomUUID(),
        agentId,
        text: "empty",
        mentions: [],
        mode: "queue",
      });
      expect(sent.status).toBe("accepted");
      const session = await claude.waitForSend(1);
      expect(session.resumedFrom).toBeNull();
      expect(session.sent[0]?.text).toBe("empty");
      session.emit({ type: "turn.done", status: "completed", message: null });
    },
  );

  it("requires an existing handoff target to own and still use the source identity before enqueueing", async () => {
    const { host, repo, run, finish, create, profile } = await fixture();
    const a = await profile("A");
    const b = await profile("B");
    const source = await finish(await run(create({ authBindingOverride: fixed(a) })));
    const same = repo.agent(await finish(await run(create({ authBindingOverride: fixed(a) }))))!;
    const other = repo.agent(await finish(await run(create({ authBindingOverride: fixed(b) }))))!;
    expect(() => assertHandoffTarget(host, source, same)).not.toThrow();
    expect(() => assertHandoffTarget(host, source, other)).toThrow(/verify/);
    expect(() => assertHandoffTarget(host, source, { ...same, authBindingOverride: fixed(b) })).toThrow(/verify/);
    expect(() => assertHandoffTarget(host, source, { ...same, accountHistory: undefined })).toThrow(/verify/);
    expect(() => assertHandoffTarget(host, "missing", same)).toThrow(/verify/);
  });

  it("delivers a verified idle handoff once and stops a second one when the source is archived during resume", async () => {
    const { host, repo, codex, run, finish, create, profile } = await fixture();
    const authBindingOverride = fixed(await profile("Shared"));
    const fromAgentId = await finish(await run(create({ authBindingOverride })));
    const targetAgentId = await finish(await run(create({ authBindingOverride })));
    const handoff = (summary: string) =>
      run({
        type: "agent.handoff",
        commandId: randomUUID(),
        fromAgentId,
        targetAgentId,
        targetWorkspaceId: create().workspaceId,
        summary,
        files: [],
      });
    const first = await handoff("Allowed summary");
    expect(first.status, first.error?.message).toBe("accepted");
    const target = await codex.waitForSend(2, 2);
    expect(target.sent[1]?.text).toContain("Allowed summary");
    target.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(repo.agent(targetAgentId)?.state).toBe("idle"));
    host.runtime.closeIdle(targetAgentId);
    const resume = codex.resume!;
    const duringResume = vi.spyOn(codex, "resume").mockImplementationOnce(async (ref, options) => {
      const session = await resume(ref, options);
      repo.write(() => repo.saveAgent({ ...repo.agent(fromAgentId)!, archived: true }));
      return session;
    });
    const revoked = await handoff("Revoked summary");
    expect(revoked.status, revoked.error?.message).toBe("accepted");
    await vi.waitFor(() => expect(repo.latestTurn(targetAgentId)?.status).toBe("failed"));
    expect(duringResume).toHaveBeenCalledOnce();
    expect(codex.sessions.flatMap((session) => session.sent).filter((input) => input.text.includes("summary"))).toEqual(
      [expect.objectContaining({ text: expect.stringContaining("Allowed summary") })],
    );
  });

  it("holds a device handoff when the source loses access or the original grant row is absent", async () => {
    const { host, repo, codex, run, finish, create, profile } = await fixture();
    const authBindingOverride = fixed(await profile("Shared"));
    const destination = repo.workspace(create().workspaceId)!;
    const source = { ...destination, id: "source-workspace", path: mkdtempSync(join(destination.path, "source-")) };
    repo.write(() => repo.saveWorkspace(source));
    const fromAgentId = await finish(await run(create({ authBindingOverride, workspaceId: source.id })));
    const targetAgentId = (await run(create({ authBindingOverride }))).result!.agentId!;
    const target = await codex.waitForSend(2);
    const grant: DeviceGrant = {
      id: "fixture-device",
      name: "Fixture",
      scope: "selected_workspaces",
      workspaceIds: [source.id, destination.id],
      capabilities: ["read", "operate"],
      paths: [],
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
      devicePublicKey: "synthetic",
    };
    const live = vi.spyOn(host.devices, "liveGrant").mockReturnValue(grant);
    const queued = await executeCommand(
      { ...host, authority: { id: grant.id, deviceGrant: grant, workspaceIds: grant.workspaceIds } },
      {
        type: "agent.handoff",
        commandId: randomUUID(),
        fromAgentId,
        targetAgentId,
        targetWorkspaceId: destination.id,
        summary: "Device-scoped summary",
        files: [],
      },
    );
    expect(queued.status, queued.error?.message).toBe("accepted");
    const item = repo.pendingFollowUps(targetAgentId)[0]!;
    expect(item.accountProvenance?.requiresGrant).toBe(true);
    expect(JSON.stringify(item)).not.toContain(grant.id);
    live.mockReturnValue({ ...grant, workspaceIds: [destination.id] });
    const steer = () =>
      run({
        type: "agent.followUp.steer",
        commandId: randomUUID(),
        agentId: targetAgentId,
        itemId: item.id,
        revision: repo.pendingFollowUps(targetAgentId)[0]!.revision,
      });
    expect((await steer()).status).toBe("rejected");
    expect(target.steered).toHaveLength(0);
    live.mockRestore();
    expect(host.devices.liveGrant(grant.id)).toBeNull();
    expect((await steer()).status).toBe("rejected");
    expect(target.steered).toHaveLength(0);
    vi.spyOn(host.devices, "liveGrant").mockReturnValue(grant);
    // Losing the queue's authority row must never promote a device to local access.
    repo.write(() => host.scheduler.forgetFollowUp(item.id));
    expect((await steer()).status).toBe("rejected");
    expect(target.steered).toHaveLength(0);
    expect(repo.pendingFollowUps(targetAgentId)).toEqual([item]);
    repo.write(() => host.scheduler.rememberFollowUp(item.id, grant.id));
    const restored = await steer();
    expect(restored.status, restored.error?.message).toBe("accepted");
    expect(target.steered).toEqual([
      expect.objectContaining({ text: expect.stringContaining("Device-scoped summary") }),
    ]);
    expect(repo.pendingFollowUps(targetAgentId)).toHaveLength(0);
  });

  it("rechecks access to both workspaces before delivering a second reply on the same account", async () => {
    const { host, repo, codex, run, finish, create, profile } = await fixture();
    const base = repo.workspace(create().workspaceId)!;
    const project = { id: "shared-project", name: "Shared", personal: false, createdAt: Date.now() };
    const workspace = (id: string) => ({
      ...base,
      id,
      name: id,
      role: null,
      projectId: project.id,
      path: mkdtempSync(join(base.path, `${id}-`)),
    });
    const worker = workspace("worker");
    const reviewer = workspace("reviewer");
    repo.write(() => {
      repo.saveProject(project);
      repo.saveWorkspace(worker);
      repo.saveWorkspace(reviewer);
    });
    const authBindingOverride = fixed(await profile("Shared"));
    const fromAgentId = await finish(await run(create({ workspaceId: worker.id, authBindingOverride })));
    const toAgentId = await finish(await run(create({ workspaceId: reviewer.id, authBindingOverride })));
    const session = codex.sessions[0]!;
    const asAgent = (id: string, command: Command) => {
      const agentPrincipal = host.agentAccess.principalForAgent(id)!;
      expect(host.agentAccess.checkCommand(agentPrincipal, command)).toBeNull();
      return executeCommand({ ...host, authority: { id: `agent:${id}`, agentPrincipal } }, command);
    };
    const ask = async (question: string) => {
      const receipt = await asAgent(fromAgentId, {
        type: "agent.ask",
        commandId: randomUUID(),
        fromAgentId,
        toAgentId,
        question,
        options: [],
        blocking: true,
      });
      expect(receipt.status, receipt.error?.message).toBe("accepted");
      return receipt.result!.questionId!;
    };
    const answer = (questionId: string, reply: string) =>
      asAgent(toAgentId, { type: "agent.reply", commandId: randomUUID(), questionId, reply });
    const first = await ask("Which module?");
    const initial = await answer(first, "Parser");
    expect(initial.status, initial.error?.message).toBe("accepted");
    await vi.waitFor(() => expect(session.sent[1]?.text).toContain("Reply: Parser"));
    session.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(repo.agent(fromAgentId)?.state).toBe("idle"));

    const second = await ask("Which mode?");
    const agent = repo.agent(toAgentId)!;
    repo.write(() => repo.saveAgent({ ...agent, scopeFence: { kind: "spec", allowCodeWrite: false } }));
    expect((await answer(second, "Revoked")).error?.code).toBe("handoff_blocked");
    repo.write(() => repo.saveAgent(agent));
    repo.write(() => {
      repo.saveProject({ ...project, id: "another-project", name: "Another" });
      repo.saveWorkspace({ ...reviewer, projectId: "another-project" });
    });
    expect((await answer(second, "Wrong project")).error?.code).toBe("handoff_blocked");
    expect(repo.crossQuestion(second)).toMatchObject({ status: "open", reply: null });
    expect(repo.pendingFollowUps(fromAgentId)).toHaveLength(0);
    expect(session.sent).toHaveLength(2);
    repo.write(() => repo.saveWorkspace(reviewer));

    const accepted = await answer(second, "Strict");
    expect(accepted.status, accepted.error?.message).toBe("accepted");
    await vi.waitFor(() => expect(session.sent[2]?.text).toContain("Question: Which mode?\nReply: Strict"));
    expect(session.sent[2]?.text).toContain(`question=${second}`);
    expect(session.sent).toHaveLength(3);
    expect(repo.crossQuestion(first)).toMatchObject({ status: "answered", reply: "Parser" });
    expect(repo.crossQuestion(second)).toMatchObject({ status: "answered", reply: "Strict" });
    session.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("rejects a real cross-account reply before answering, queueing or steering", async () => {
    const { repo, codex, run, finish, create, profile } = await fixture();
    const toAgentId = await finish(await run(create({ authBindingOverride: fixed(await profile("Coordinator")) })));
    const created = await run(create({ authBindingOverride: fixed(await profile("Worker")) }));
    const fromAgentId = created.result!.agentId!;
    const worker = await codex.waitForSend(2);
    const asked = await run({
      type: "agent.ask",
      commandId: randomUUID(),
      fromAgentId,
      toAgentId,
      question: "Choose one",
      options: [],
      blocking: true,
    });
    expect(asked.status, asked.error?.message).toBe("accepted");
    const questionId = asked.result!.questionId!;
    const reply = await run(
      { type: "agent.reply", commandId: randomUUID(), questionId, reply: "Private answer" },
      `agent:${toAgentId}`,
    );
    expect(reply.error?.code).toBe("handoff_blocked");
    expect(repo.crossQuestion(questionId)?.status).toBe("open");
    expect(repo.pendingFollowUps(fromAgentId)).toHaveLength(0);
    expect(worker.sent).toHaveLength(1);
    expect(worker.steered).toHaveLength(0);
  });

  it("binds a remote assignment to the admitted first dispatch, account and receiving Agent", async () => {
    const { host, repo, run, finish, create, profile } = await fixture();
    const a = await profile("A");
    const b = await profile("B");
    const command = create({ authBindingOverride: fixed(a) });
    const id = await finish(await run(command));
    const child = { ...repo.agent(id)!, id: "child", assignmentId: "remote", accountHistory: undefined };
    const launch = host.authResolver.resolveForAgent(child, null);
    const input = { ...command, assignmentId: child.assignmentId, pairedDispatch: true };
    const local = admitAccount(host, child, input, Date.now(), null).accountAdmission;
    const remote = admitAccount(host, child, input, Date.now(), null, { peerAssignmentId: "remote" }).accountAdmission;
    expect(verifyAccountAdmission(repo, host.executors, child, launch, local)).toBe(false);
    expect(verifyAccountAdmission(repo, host.executors, child, launch, remote)).toBe(true);
    expect(verifyAccountAdmission(repo, host.executors, { ...child, assignmentId: "other" }, launch, remote)).toBe(
      false,
    );
    expect(verifyAccountAdmission(repo, host.executors, { ...child, id: "other" }, launch, remote)).toBe(false);
    const other = host.authResolver.resolveForAgent({ ...child, authBindingOverride: fixed(b) }, null);
    expect(verifyAccountAdmission(repo, host.executors, child, other, remote)).toBe(false);
  });

  it("rechecks the sending account for a delegated context and a queued handoff with no interactive receipt", async () => {
    const { host, repo, run, finish, create, profile } = await fixture();
    const a = await profile("Source");
    const b = await profile("Other");
    const sourceId = await finish(await run(create({ text: "REPORT_ORIGIN", authBindingOverride: fixed(a) })));
    const source = repo.agent(sourceId)!;
    const agent = { ...source, id: "delegated-child", nativeRef: null, accountHistory: undefined };
    const prior = host.authResolver.resolveForAgent(agent, null);
    const other = { ...agent, authBindingOverride: fixed(b) };
    const next = host.authResolver.resolveForAgent(other, null);
    const assignmentId = "assignment";
    const assignment = {
      targetHostId: "local",
      fromAgent: { agentId: sourceId, hostId: "local" },
      context: {
        objective: "Review",
        background: "REPORT_ORIGIN",
        decisions: [],
        refs: [],
        constraints: [],
        acceptanceCriteria: [],
      },
    } as unknown as NonNullable<ReturnType<typeof repo.assignment>>;
    const lookup = vi.spyOn(repo, "assignment").mockReturnValue(assignment);
    for (const provenance of [{ assignmentId }, { forkOf: sourceId, forkMode: null }]) {
      expect(verifyAccountAdmission(repo, host.executors, { ...agent, ...provenance }, prior)).toBe(true);
      expect(verifyAccountAdmission(repo, host.executors, { ...other, ...provenance }, next)).toBe(false);
    }
    const context = { ...assignment.context, background: "" };
    for (const patch of [
      { context: { ...context, constraints: ["Source constraint"] } },
      { context: { ...context, acceptanceCriteria: ["Source requirement"] } },
      { context, dispatchMentions: [{ kind: "file" as const, ref: "fixture.txt", label: "fixture.txt" }] },
    ]) {
      lookup.mockReturnValue({ ...assignment, ...patch });
      expect(verifyAccountAdmission(repo, host.executors, { ...agent, assignmentId }, prior)).toBe(true);
      expect(verifyAccountAdmission(repo, host.executors, { ...other, assignmentId }, next)).toBe(false);
    }
    lookup.mockReturnValue(assignment);
    repo.write(() => repo.saveAgent({ ...source, archived: true }));
    expect(verifyAccountAdmission(repo, host.executors, { ...agent, assignmentId }, prior)).toBe(false);
  });

  it("blocks foreign, unknown and mixed history, including fork and executor switch bypasses", async () => {
    const { repo, codex, claude, profile, create, run, finish, nativeFork } = await fixture();
    const a = await profile("A"),
      foreign = await profile("Foreign", "other"),
      unknown = await profile("Unknown", null);
    const sourceAgentId = await finish(await run(create({ authBindingOverride: fixed(a), text: "NEVER_FORWARD" })));
    for (const p of [foreign, unknown]) {
      const result = await run(create({ authBindingOverride: fixed(p), carriedContext: { sourceAgentId } }));
      expect(result.error?.code).toBe("handoff_blocked");
    }
    const source = repo.agent(sourceAgentId)!;
    const branch = await run({
      type: "agent.fork",
      commandId: randomUUID(),
      agentId: sourceAgentId,
      mode: "context_carry",
    });
    expect(branch.status, branch.error?.message).toBe("accepted");
    expect(repo.pendingCarriedContext(branch.result!.agentId!)?.bundle.markdown).toContain("NEVER_FORWARD");
    const confirmed = await run(create({ authBindingOverride: fixed(a), carriedContext: { sourceAgentId } }));
    await finish(confirmed);
    expect(codex.sessions[1]?.sent[0]?.text).toContain("NEVER_FORWARD");
    const turn = repo.turns(sourceAgentId).at(-1)!;
    const attempt = turn.accountAttempts!.at(-1)!;
    repo.write(() => repo.saveTurn({ ...turn, accountAttempts: [{ ...attempt, subject: "unknown" }, attempt] }));
    expect((await run(create({ authBindingOverride: fixed(a), carriedContext: { sourceAgentId } }))).status).toBe(
      "rejected",
    );
    for (const mode of ["native", "context_carry"] as const) {
      expect((await run({ type: "agent.fork", commandId: randomUUID(), agentId: source.id, mode })).status).toBe(
        "rejected",
      );
    }
    expect(nativeFork).not.toHaveBeenCalled();
    const switched = await run({
      type: "agent.switchExecutor",
      commandId: randomUUID(),
      agentId: source.id,
      executor: "claude",
    });
    if (switched.status === "accepted") {
      const sent = await run({
        type: "agent.send",
        commandId: randomUUID(),
        agentId: source.id,
        text: "next",
        mode: "queue",
        mentions: [],
      });
      expect(sent.status).toBe("rejected");
    }
    expect(claude.sessions).toHaveLength(0);
    expect(codex.sessions).toHaveLength(2);
  });

  it("never silently launches with a missing credential, MCP field or locked vault", async () => {
    const { host, create } = await fixture();
    const target = create();
    const adoption = (id: string) =>
      ({
        servers: [
          {
            server: { transport: "stdio", env: [{ variable: "TEST_MCP", credentialId: id, credentialField: "token" }] },
          },
        ],
      }) as unknown as LibraryAdoption;
    const credential = host.vault.create({
      label: "Demo",
      kind: "api_key",
      provider: "openai",
      secrets: { apiKey: "synthetic" },
    });
    const bound = { ...target, authBindingOverride: { kind: "host_credential" as const, credentialId: credential.id } };
    const missing = vi.spyOn(host.vault, "readSecrets").mockReturnValue(null);
    expect(() => host.authResolver.resolveForTarget(bound, null)).toThrow(/cannot be read/);
    expect(() => host.authResolver.resolveForTarget(target, adoption("missing"))).toThrow(/cannot be read/);
    for (const server of [
      { transport: "stdio", env: [], args: ["--token=vault:missing:token"] },
      { transport: "stdio", env: [], localOverride: { args: ["vault:missing:token"] } },
      { transport: "http", oauth: { mode: "app", clientSecretCredentialId: "missing" } },
      { transport: "http", bearerCredentialId: "missing" },
      { transport: "sse", headers: [{ name: "X-Test", credentialId: "missing" }] },
      {
        transport: "http",
        activeHeaderAccountId: "active",
        headerAccounts: [{ id: "active", headers: [], bearerCredentialId: "missing" }],
      },
    ]) {
      const library = { servers: [{ server }] } as unknown as LibraryAdoption;
      expect(() => host.authResolver.resolveForTarget(target, library)).toThrow(/cannot be read/);
    }
    missing.mockReturnValue({ secrets: { apiKey: "synthetic" } });
    expect(() => host.authResolver.resolveForTarget(target, adoption("field"))).toThrow(/required MCP/);
    missing.mockClear();
    vi.spyOn(host.vault, "available", "get").mockReturnValue(false);
    expect(() => host.authResolver.resolveForTarget(bound, null)).toThrow(/vault is unavailable/);
    expect(() => host.authResolver.resolveForTarget(target, adoption("locked"))).toThrow(/vault is unavailable/);
    expect(missing).not.toHaveBeenCalled();
    expect(host.authResolver.resolveForTarget(target, null).resolvedTargetKey).toBe("native_default");
  });
});
