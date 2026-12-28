import { createFakeAdapter, type NativeUsageRecord, normalizeCwdKey, scanNativeUsage } from "@ramulus/agents";
import type { ExecutorAuthInfo, RateLimitSummary } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { type Db, openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import { Executors } from "./agents/executors.ts";
import { UsageAnalyticsService } from "./usage.ts";

vi.mock("@ramulus/agents", async (load) => ({
  ...(await load<typeof import("@ramulus/agents")>()),
  normalizeCwdKey: vi.fn(async (cwd: string) => cwd),
  scanNativeUsage: vi.fn(),
}));

const now = Date.UTC(2026, 11, 15, 12);
const month = Date.UTC(2026, 10, 30, 16); // midnight in UTC+8
const options = { tzOffsetMinutes: 480, allowedWorkspaceIds: new Set(["visible"]) };
let db: Db;
afterEach(() => {
  db.close();
  vi.clearAllMocks();
});

function createRepo() {
  db = openDb(":memory:");
  db.exec(`INSERT INTO projects(id,name,personal,created_at) VALUES ('p','Project',0,0);
    INSERT INTO workspaces(id,project_id,host_id,name,path,archived,created_at)
      VALUES ('visible','p','host','Visible','/project',0,0), ('hidden','p','host','Hidden','/project/sub',0,1);
    INSERT INTO agents(id,workspace_id,executor,title,native_executor,native_id,data) VALUES
      ('rich','visible','codex','Rich','codex','rich','{"model":"fallback"}'),
      ('legacy','visible','codex','Legacy','codex','legacy','{"model":"fallback"}'),
      ('private','hidden','codex','Private','codex','private',
       '{"id":"private","workspaceId":"hidden","model":"secret",
         "nativeRef":{"executor":"codex","nativeId":"private"}}');`);
  return new Repo(db, () => ({ primary: true, unavailable: null, branch: null, worktree: false, git: null }));
}

function fixture(records: NativeUsageRecord[] = []) {
  const repo = createRepo();
  const usage = new UsageAnalyticsService({
    repo,
    db,
    now: () => now,
    env: {},
    nativeRoots: [],
    enableLiveQuotas: false,
  });
  vi.mocked(scanNativeUsage).mockResolvedValue({
    sources: [{ source: "codex", available: true, truncatedFiles: 0 }],
    records,
    rateLimits: [
      {
        executor: "codex",
        windows: [
          {
            id: "day",
            label: "Day",
            group: null,
            usedPercent: 45,
            resetsAt: now + 1000,
            displayValue: null,
            textOnly: false,
          },
        ],
        ordinaryUsageAllowed: true,
        spendControlReached: false,
        updatedAt: now,
      },
    ],
  });
  return { usage, repo };
}

function limits(usedPercent: number): RateLimitSummary {
  return {
    ordinaryUsageAllowed: true,
    spendControlReached: false,
    updatedAt: now,
    windows: [{ id: "day", label: "Day", usedPercent, resetsAt: now + 60_000 }],
  };
}

async function quotaFixture() {
  const repo = createRepo();
  const auth: ExecutorAuthInfo = {
    topology: "single-account",
    state: "authenticated",
    activeAccountId: "shared",
    accounts: [
      {
        id: "shared",
        organizationId: "first",
        provider: "test",
        source: "native_store",
        authKind: "subscription_oauth",
        status: "active",
        isActive: true,
        email: null,
        displayName: null,
        orgOrWorkspace: null,
        plan: null,
        endpoint: null,
        expiresAt: null,
        rateLimits: null,
      },
    ],
    canSwitchAccount: true,
    canLogout: true,
    supportsIsolatedProfiles: false,
    methods: [],
    manualCommand: null,
    lastCheckedAt: now,
  };
  const read = vi.fn(async () => limits(24));
  const adapter = createFakeAdapter({ id: "codex", readiness: { auth }, auth: { readRateLimits: read } });
  const env = { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" };
  const executors = new Executors([adapter], repo, { env, now: () => now });
  await executors.refreshOne(adapter.id);
  const usage = new UsageAnalyticsService({ db, repo, executors, env, now: () => now, enableNativeScan: false });
  return { usage, read, executors, auth };
}

it("detaches invalidated quota probes and coalesces new reads even when the old probe finishes last", async () => {
  const { usage, read, executors } = await quotaFixture();
  let finish!: (value: RateLimitSummary) => void;
  read.mockReturnValueOnce(
    new Promise<RateLimitSummary>((resolve) => {
      finish = resolve;
    }),
  );
  const previous = usage.getQuotas(undefined, true);
  usage.invalidateQuotas();
  const current = usage.getQuotas(undefined, true);
  const joined = usage.getSummary();
  expect(read).toHaveBeenCalledTimes(2);
  const expected = await current;
  expect(expected).toMatchObject([{ windows: [{ usedPercent: 24 }] }]);
  expect((await joined).quotas).toEqual(expected);
  finish(limits(91));
  expect(await previous).toEqual(expected);
  expect(await usage.getQuotas()).toEqual(expected);
  expect(read).toHaveBeenCalledTimes(2);
  executors.close();
});

it("keeps a pool seed through probe completion but never reuses it or cached limits for another organization", async () => {
  const { usage, read, executors, auth } = await quotaFixture();
  usage.seedExecutorRateLimit("codex", limits(91));
  usage.invalidateQuotas();
  expect(await usage.getQuotas()).toMatchObject([{ organizationId: "first", windows: [{ usedPercent: 91 }] }]);
  expect(read).not.toHaveBeenCalled();
  auth.accounts = [{ ...auth.accounts[0]!, organizationId: "second" }];
  await executors.refreshOne("codex");
  expect(await usage.getQuotas()).toMatchObject([{ organizationId: "second", windows: [{ usedPercent: 24 }] }]);
  expect(read).toHaveBeenCalledOnce();
  executors.close();
});

function log(nativeId: string, cwd = "/project"): NativeUsageRecord {
  return {
    source: "codex",
    executor: "codex",
    nativeId,
    cwd,
    title: nativeId,
    model: "native-model",
    timestamp: now,
    inputTokens: 10,
    outputTokens: 2,
    cacheReadTokens: 1,
    cacheWriteTokens: 0,
    reasoningTokens: 1,
    reportedCostUsd: 2,
  };
}

it("skips the 30k-row join for native and skips all native path normalization for Ramulus", async () => {
  const { usage, repo } = fixture([log("rich"), ...Array.from({ length: 100 }, () => log("private"))]);
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30000)
    INSERT INTO turns(id,agent_id,idx,data)
      SELECT 't'||i,case when i=1 then 'rich' else 'private' end,i,'{"usage":{"reasoningTokens":2}}' FROM n;`);
  db.prepare(`INSERT INTO turn_usage(turn_id,agent_id,input_tokens,output_tokens,cost_usd,recorded_at)
    SELECT id,agent_id,1,1,1,? FROM turns`).run(now);
  // Observe the actual projection without replaying SQL or assuming a particular time range binding.
  const projected: unknown[] = [];
  const statements: string[] = [];
  const bindingPlan: string[] = [];
  let bindingReads = 0;
  const stmt = db.stmt;
  db.stmt = <P extends unknown[], R>(sql: string) => {
    statements.push(sql);
    const statement = stmt<P, R>(sql);
    const bindings = sql.includes("agent_native_sessions");
    if (!bindings && !sql.includes("FROM turn_usage")) return statement;
    return new Proxy(statement, {
      get(target, key) {
        if (key !== "all") return Reflect.get(target, key, target);
        return (...params: P) => {
          const rows = target.all(...params);
          if (bindings) {
            bindingReads++;
            if (!bindingPlan.length) {
              const plan = db.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
              bindingPlan.push(...plan.map((row) => row.detail));
            }
          } else projected.push(...rows);
          return rows;
        };
      },
    });
  };
  const workspaces = vi.spyOn(repo, "workspaces");
  const scoped = await usage.getSummary("30d", { ...options, source: "ramulus" });
  expect(workspaces).not.toHaveBeenCalled();
  expect(normalizeCwdKey).not.toHaveBeenCalled();
  expect(scanNativeUsage).not.toHaveBeenCalled();
  expect(scoped.totals).toMatchObject({ turns: 1, reasoningTokens: 2, reportedCostUsd: 1 });
  expect(scoped.byModel.map((m) => m.key)).toEqual(["fallback"]);
  expect(projected).toHaveLength(1);
  expect(projected[0]).not.toHaveProperty("turn_data");
  expect(projected[0]).not.toHaveProperty("agent_data");
  expect(bindingReads).toBe(0);
  statements.length = 0;
  const native = await usage.getSummary("30d", { ...options, source: "native" });
  expect(native.totals.turns).toBe(1);
  expect(native.topSessions[0]?.nativeId).toBe("rich");
  expect(native.quotas[0]?.windows[0]?.usedPercent).toBe(45);
  expect(statements.filter((sql) => sql.includes("turn_usage"))).toHaveLength(0);
  expect(bindingReads).toBe(1);
  expect(bindingPlan).toEqual(
    expect.arrayContaining([
      expect.stringContaining("agents_native_ref (native_executor=? AND native_id=?)"),
      expect.stringContaining("agent_native_sessions_ref (executor=? AND native_id=?)"),
    ]),
  );
  projected.length = 0;
  const mixed = await usage.getSummary("30d", { ...options, source: "all" });
  expect(projected).toHaveLength(1);
  expect(bindingReads).toBe(2);
  expect(mixed.sources.find((s) => s.id === "codex")?.deduplicatedSessions).toBe(1);
  expect(scanNativeUsage).toHaveBeenCalledTimes(1);
});

it("keeps mixed-session ownership, legacy replacement, month boundaries and quota attribution", async () => {
  const { usage } = fixture([
    log("legacy", "/elsewhere"),
    log("rich"),
    log("private"),
    log("separate"),
    log("nested", "/project/sub/file"),
  ]);
  const add = (id: string, agent: string, stamp: number, output: number, cost: number | null, data: string) => {
    db.prepare("INSERT INTO turns(id,agent_id,idx,data) VALUES (?,?,1,?)").run(id, agent, data);
    db.prepare(
      "INSERT INTO turn_usage(turn_id,agent_id,input_tokens,output_tokens,cost_usd,recorded_at) VALUES (?,?,100,?,?,?)",
    ).run(id, agent, output, cost, stamp);
  };
  add("before", "rich", month - 1, 1, 10, "{}");
  add("boundary", "rich", month, 1, 3, "broken");
  add("reported", "rich", now, 20, 5, '{"usage":{"executor":"claude","model":"turn-model","reasoningTokens":7}}');
  add("context", "legacy", now, 0, null, "{}");
  add("private", "private", now, 10, 100, "{}");
  usage.updateBudget({ monthlyLimitUsd: 11, warnAtPercent: 80 });
  const mixed = await usage.getSummary("7d", { ...options, source: "all" });
  expect(mixed.totals).toEqual({
    turns: 3,
    sessions: 3,
    inputTokens: 120,
    outputTokens: 24,
    cacheReadTokens: 2,
    cacheWriteTokens: 0,
    reasoningTokens: 9,
    estimatedCostUsd: 9,
    reportedCostUsd: 9,
    // Each one-token native cache hit uses the fallback rate, rounded per record.
    estimatedCacheSavingsUsd: 0.000002,
    costSource: "reported",
  });
  expect(mixed.sources.map((s) => [s.id, s.turns, s.deduplicatedSessions])).toEqual([
    ["ramulus", 1, 0],
    ["codex", 2, 1],
  ]);
  expect(mixed.topSessions.map((s) => [s.key, s.origin, s.title, s.workspaceId, s.model])).toEqual([
    ["ramulus:rich", "ramulus", "Rich", "visible", "turn-model"],
    ["ramulus:legacy", "native", "Legacy", "visible", "native-model"],
    ["native:codex:separate", "native", "separate", "visible", "native-model"],
  ]);
  expect(mixed.byDay.map((d) => d.day)).toEqual(["2026-12-15"]);
  expect(mixed.byWorkspace.map((w) => w.key)).toEqual(["visible"]);
  expect(mixed.currentMonthCostUsd).toBe(12);
  expect(mixed.currentMonthTokens).toBe(245);
  expect(mixed.budgetAlert).toBe("exceeded");
  const native = await usage.getSummary("7d", { ...options, source: "native" });
  expect(native.quotas).toEqual(mixed.quotas);
  expect(native.topSessions.map((s) => [s.key, s.title, s.workspaceId])).toEqual([
    ["native:codex:rich", "rich", "visible"],
    ["native:codex:separate", "separate", "visible"],
  ]);
  expect(native.totals).toMatchObject({ turns: 2, sessions: 2, reportedCostUsd: 4 });
  expect(native.currentMonthCostUsd).toBe(4);
  expect(native.currentMonthTokens).toBe(24);
  const local = await usage.getSummary("7d", { ...options, source: "ramulus" });
  expect(local.quotas).toEqual([]);
  expect(local.totals).toMatchObject({ turns: 2, inputTokens: 200, outputTokens: 20, reasoningTokens: 7 });
  expect(local.currentMonthCostUsd).toBe(8);
  expect(local.currentMonthTokens).toBe(321);
  const unrestricted = await usage.getSummary("30d", { source: "all", tzOffsetMinutes: 480 });
  expect(unrestricted.totals.turns).toBe(7);
  expect(unrestricted.sources.find((s) => s.id === "codex")?.deduplicatedSessions).toBe(2);
  expect(unrestricted.currentMonthCostUsd).toBe(114);
  expect(unrestricted.byDay.map((d) => d.day)).toEqual(["2026-11-30", "2026-12-01", "2026-12-15"]);
  for (const source of ["all", "ramulus", "native"]) {
    const empty = await usage.getSummary("7d", { source, allowedWorkspaceIds: new Set() });
    expect(empty.totals.turns).toBe(0);
    expect(empty.currentMonthCostUsd).toBe(0);
    expect(empty.sources.every((s) => s.deduplicatedSessions === 0)).toBe(true);
  }

  // Hidden owners veto both legacy replacement and the duplicate count, even after an executor switch.
  db.exec(`INSERT INTO agent_native_sessions(agent_id,executor,native_id)
    VALUES ('private','CoDeX','legacy'), ('private','CODEX','rich')`);
  const conflict = await usage.getSummary("7d", { ...options, source: "all" });
  expect(conflict.sources.find((s) => s.id === "codex")?.deduplicatedSessions).toBe(0);
  expect(conflict.topSessions.find((s) => s.agentId === "legacy")).toMatchObject({
    origin: "ramulus",
    inputTokens: 100,
    outputTokens: 0,
  });
});

it("hides mixed-case current and historical bindings while preserving case-sensitive native IDs", async () => {
  const { usage } = fixture([
    { ...log("private"), title: "Hidden current session" },
    { ...log("previous"), title: "Hidden historical session" },
    log("Private"),
  ]);
  // All three logs point at the visible root. Neither hidden session has a billed turn.
  db.exec(`UPDATE agents SET native_executor='Codex', data=json_set(data, '$.nativeRef.executor', 'Codex')
    WHERE id='private';
    INSERT INTO agent_native_sessions(agent_id,executor,native_id) VALUES ('private','CoDeX','previous')`);
  for (const source of ["all", "native"]) {
    const scoped = await usage.getSummary("7d", { ...options, source, includeQuotas: false });
    expect(scoped.topSessions.map((s) => [s.nativeId, s.title])).toEqual([["Private", "Private"]]);
    expect(scoped.totals).toMatchObject({ sessions: 1, turns: 1, reportedCostUsd: 2 });
    expect(scoped.currentMonthCostUsd).toBe(2);
    expect(scoped.sources.find((s) => s.id === "codex")?.deduplicatedSessions).toBe(0);
  }
  const operator = await usage.getSummary("7d", { source: "all", includeQuotas: false });
  expect(operator.totals).toMatchObject({ sessions: 3, turns: 3, reportedCostUsd: 6 });
  expect(scanNativeUsage).toHaveBeenCalledOnce();
});

it("excludes native logs under a hidden root from visible deduplication counts", async () => {
  const { usage } = fixture([log("rich", "/project/sub")]);
  db.exec("INSERT INTO turns(id,agent_id,idx,data) VALUES ('t','rich',1,'{}')");
  db.prepare(
    "INSERT INTO turn_usage(turn_id,agent_id,input_tokens,output_tokens,recorded_at) VALUES ('t','rich',1,1,?)",
  ).run(now);
  const scoped = await usage.getSummary("7d", { ...options, source: "all" });
  expect(scoped.topSessions.map((s) => s.key)).toEqual(["ramulus:rich"]);
  expect(scoped.sources.find((s) => s.id === "codex")?.deduplicatedSessions).toBe(0);
  const operator = await usage.getSummary("7d", { source: "all" });
  expect(operator.sources.find((s) => s.id === "codex")?.deduplicatedSessions).toBe(1);
});

it("checks current and historical native bindings without billed turns on every cached scan", async () => {
  const { usage, repo } = fixture();
  vi.mocked(scanNativeUsage).mockResolvedValue({
    sources: [
      { source: "codex", available: true, truncatedFiles: 0 },
      { source: "qwen", available: true, truncatedFiles: 0 },
    ],
    records: [
      log("private"),
      log("previous"),
      { ...log("previous"), source: "qwen", executor: "qwen-code" },
      log("unbound"),
      log("nested", "/project/sub/file"),
    ],
    rateLimits: [],
  });
  // The initial native scan predates the Qwen binding. A later switch leaves only its history.
  const initial = await usage.getSummary("7d", { ...options, source: "native" });
  expect(initial.topSessions.map((s) => s.key)).toEqual([
    "native:codex:previous",
    "native:qwen:previous",
    "native:codex:unbound",
  ]);
  db.exec("INSERT INTO agent_native_sessions(agent_id,executor,native_id) VALUES ('private','qwen-code','previous')");
  expect(repo.agentsByNativeRef("qwen-code", "previous")).toMatchObject([{ id: "private", workspaceId: "hidden" }]);
  for (const source of ["native", "all"]) {
    const scoped = await usage.getSummary("7d", { ...options, source, includeQuotas: false });
    expect(scoped.topSessions.map((s) => s.key)).toEqual(["native:codex:previous", "native:codex:unbound"]);
    expect(scoped.currentMonthCostUsd).toBe(4);
    expect(scoped.sources.every((s) => s.deduplicatedSessions === 0)).toBe(true);
  }
  const operator = await usage.getSummary("7d", { source: "native" });
  expect(operator.totals).toMatchObject({ turns: 5, reportedCostUsd: 10 });
  expect(scanNativeUsage).toHaveBeenCalledOnce();
});
