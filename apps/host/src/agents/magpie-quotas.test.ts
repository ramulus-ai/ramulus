import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentAdapter,
  quotaHeadroom,
  type RateLimitSummary,
  type Readiness,
  UsageExecutorQuota,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Executors } from "../application/agents/executors.ts";
import { UsageAnalyticsService } from "../application/usage.ts";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import {
  fetchMagpieQuotas,
  MagpieQuotaReader,
  normalizeMagpieProviderExecutor,
  parseMagpieQuotasPayload,
} from "./magpie-quotas.ts";

const cleanups: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanups.length > 0) {
    rmSync(cleanups.pop()!, { recursive: true, force: true });
  }
});

describe("Magpie quota parser and unified UsageAnalyticsService quotas", () => {
  it("keeps unread, deferred and historical readings distinct from measured percentage windows", () => {
    const date = "2026-12-20T01:00:00Z";
    const now = Date.parse(date) + 10_000;
    const parse = (windows: unknown[], extra = {}) =>
      UsageExecutorQuota.parse(parseMagpieQuotasPayload([{ provider: "codex", windows, ...extra }], { now })[0]);
    const unread = parse([{ name: "5h", used: 0, notReadSince: date }]);
    expect(unread).toMatchObject({
      stale: true,
      status: "unknown",
      updatedAt: null,
      ordinaryUsageAllowed: null,
      windows: [{ notReadSince: Date.parse(date) }],
    });
    expect(quotaHeadroom(unread, now).remaining).toBeNull();
    const deferred = parse([{ used: 0 }], { asOf: date, readDeferred: true });
    expect(deferred).toMatchObject({
      stale: true,
      status: "unknown",
      readDeferred: true,
      asOf: Date.parse(date),
      updatedAt: Date.parse(date),
    });
    const unavailable = parse([{ used: 1 }], { asOf: date, readError: "sensitive upstream text" });
    expect(unavailable).toMatchObject({ stale: true, readError: "unavailable" });
    expect(JSON.stringify(unavailable)).not.toContain("sensitive");
    const fraction = parse([{ used: 99.96 }, { used: 100, aside: true }, { used: 100, credits: true }]);
    expect(fraction.windows[0]!.usedPercent).toBe(99.96);
    expect(fraction.status).toBe("active");
    expect(quotaHeadroom(fraction, now).remaining).toBeCloseTo(0.04);
    expect(parse([{ used: 100, aside: true }]).ordinaryUsageAllowed).toBeNull();
    expect(parse([{ used: 100 }]).status).toBe("rate_limited");
    expect(parse([{ used: 12 }], { ordinaryUsageAllowed: false }).status).toBe("rate_limited");
  });

  it("preserves counts, balances, text and pool ownership without adding shared credits twice", () => {
    const items = ["A", "B", "C"].map((user) => ({
      provider: "codex",
      user,
      creditsPool: user === "C" ? "second" : "first",
      balance: "42 credits",
      windows: [
        { name: "Quota", amount: 45, limit: 45, unit: "requests", used: 100 },
        { name: "Wallet", balance: 12.52, unit: "USD", used: 0 },
        { name: "Credits", amount: 100, limit: 100, pool: "one", unit: "credits", used: 100 },
        { name: "Plan", display: "Enterprise", text: true },
      ],
    }));
    const rows = parseMagpieQuotasPayload(items);
    expect(rows.map((row) => row.balanceDisplay)).toEqual(["42 credits", null, "42 credits"]);
    expect(rows[0]!.creditsPool).toBe(rows[1]!.creditsPool);
    expect(rows[0]!.creditsPool).not.toBe(rows[2]!.creditsPool);
    const shared = parseMagpieQuotasPayload([
      items[0],
      { ...items[1], provider: "claude" },
      { ...items[1], provider: "claude", from: "another-gateway" },
    ]);
    expect(shared.map((row) => row.balanceDisplay)).toEqual(["42 credits", null, "42 credits"]);
    expect(rows[0]!.windows).toMatchObject([
      { amount: 45, limit: 45, unit: "requests", textOnly: true },
      { balance: 12.52, unit: "USD", textOnly: true },
      { pool: "one", unit: "credits", textOnly: true },
      { displayValue: "Enterprise", textOnly: true },
    ]);
    expect(quotaHeadroom(rows[0]!, 1)).toMatchObject({ remaining: null, exhausted: false });
  });

  it("retains each gateway independently on failure, isolates rotation and drops superseded reads", async () => {
    const reader = new MagpieQuotaReader();
    const endpoints = ["a", "b"].map((name) => ({
      baseUrl: `https://${name}.invalid`,
      credentialId: name,
      configRevision: "1",
    }));
    let time = 100;
    let fail = false;
    const fetchFn = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("a.invalid"))
        return fail
          ? new Response(null, { status: 503 })
          : Response.json([{ provider: "codex", user: "same", lapsed: "expired" }]);
      return Response.json([{ provider: "codex", user: "same", windows: [{ used: time / 10 }] }]);
    });
    const options = { env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" }, endpoints, fetchFn, now: () => time };
    await Promise.all([reader.read(options), reader.read(options)]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    reader.snapshot(options).rows[0]!.status = "active";
    fail = true;
    time = 200;
    await reader.read({ ...options, refresh: true });
    expect(reader.snapshot(options).rows).toMatchObject([
      { status: "expired", updatedAt: 100, stale: true, readError: "unavailable" },
      { status: "active", updatedAt: 200, stale: false, windows: [{ usedPercent: 20 }] },
    ]);
    endpoints[0]!.configRevision = "2";
    expect(reader.snapshot(options).rows).toHaveLength(1);
    let release!: (value: Response) => void;
    fetchFn.mockImplementationOnce(
      () =>
        new Promise<Response>((done) => {
          release = done;
        }),
    );
    const late = reader.read(options);
    await reader.read({ ...options, refresh: true });
    release(Response.json([{ provider: "codex", user: "late" }]));
    await late;
    expect(reader.snapshot(options).rows).toHaveLength(1);
    expect(reader.snapshot(options).rows[0]!.gateway?.origin).toBe("https://b.invalid");
  });

  it("keeps an anonymous rejection separate from an expired gateway through a failed reread", async () => {
    const root = makeTempDir("ramulus-usage-codex-");
    const now = Date.now();
    writeFileSync(
      join(root, "rollout.jsonl"),
      `${JSON.stringify({
        timestamp: new Date(now).toISOString(),
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: { allowed: false, primary: { used_percent: 100, resets_at: Math.floor(now / 1000) + 7200 } },
        },
      })}\n`,
    );
    const fetchFn = vi.fn(async () => Response.json([{ provider: "codex", user: "A", lapsed: "expired" }]));
    const usage = new UsageAnalyticsService({
      db: { stmt: () => ({ all: () => [] }) } as unknown as ReturnType<typeof openDb>,
      repo: {
        agentProfiles: () => [],
        executorBindings: () => [],
        workspaces: () => [],
        projects: () => [],
        getKv: () => null,
        vaultCredentials: () => [
          { id: "g", provider: "magpie", kind: "custom_gateway", baseUrl: "https://one.invalid", updatedAt: 1 },
        ],
      } as unknown as Repo,
      nativeRoots: [{ source: "codex", rootPath: root }],
      env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" },
      fetchFn,
      now: () => now,
    });
    const before = await usage.getQuotas();
    const mixed = await usage.getSummary("all", { source: "all" });
    expect(mixed.quotas).toHaveLength(2);
    expect(mixed.quotas.find((q) => q.source === "native_log")).toMatchObject({ status: "rate_limited", stale: false });
    const gateway = mixed.quotas.find((q) => q.source === "gateway_live")!;
    expect(gateway).toMatchObject({ status: "expired", windows: [] });
    gateway.status = "active";
    expect(await usage.getQuotas()).toEqual(before);
    fetchFn.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await usage.getQuotas(undefined, true)).toMatchObject([
      { source: "gateway_live", status: "expired", updatedAt: now, stale: true, readError: "unavailable" },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("uses GET for rereads and a permission-checked, single-card, throttled POST only on explicit recheck", async () => {
    const reader = new MagpieQuotaReader();
    const calls: string[] = [];
    const options = {
      env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" },
      allowRecheck: true,
      endpoints: [{ baseUrl: "http://127.0.0.1:3411", supportsRecheck: true }, { baseUrl: "https://two.invalid" }],
      fetchFn: async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${String(url)}`);
        return Response.json([
          { provider: "codex", user: "one + test" },
          { provider: "codex", user: "two" },
        ]);
      },
    };
    await reader.read({ ...options, refresh: true });
    const quota = reader.snapshot(options).rows[0]!;
    const target = {
      gatewayKey: quota.gateway!.key,
      quotaId: quota.id,
      recheckId: quota.gateway!.recheckId!,
      authorize: () => true,
    };
    expect(await reader.recheck(options, { ...target, authorize: () => false })).toBe("access_denied");
    expect(await reader.recheck(options, { ...target, quotaId: "unknown" })).toBe("unsupported");
    expect(await reader.recheck(options, { ...target, recheckId: "stale" })).toBe("unsupported");
    expect(reader.snapshot({ ...options, allowRecheck: false }).rows[0]?.gateway?.recheckId).toBeUndefined();
    expect(reader.snapshot(options).rows[2]?.gateway?.recheckId).toBeUndefined();
    expect(calls).toEqual([
      "GET http://127.0.0.1:3411/v1/magpie/quotas?kept=1",
      "GET https://two.invalid/v1/magpie/quotas?kept=1",
    ]);
    expect(await reader.recheck(options, target)).toBe("requested");
    expect(await reader.recheck(options, target)).toBe("throttled");
    expect(calls.slice(2)).toEqual([
      "POST http://127.0.0.1:3411/v1/magpie/quotas/refresh?provider=codex&user=one+%2B+test",
      "GET http://127.0.0.1:3411/v1/magpie/quotas?kept=1",
    ]);
  });

  it("keeps the previous card after a failed explicit recheck and refuses ambiguous or forwarded selectors", async () => {
    const reader = new MagpieQuotaReader();
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(null, { status: 503 })
        : Response.json([
            { provider: "codex", user: "same" },
            { provider: "codex", user: "same" },
            { provider: "codex", user: "peer", from: "other" },
            { provider: "codex", user: "one", windows: [{ used: 18 }] },
          ]),
    );
    const options = {
      env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" },
      allowRecheck: true,
      endpoints: [{ baseUrl: "http://127.0.0.1:3411", configRevision: "1", supportsRecheck: true }],
      fetchFn,
      now: () => 1000,
    };
    await reader.read(options);
    for (const quota of reader.snapshot(options).rows) {
      const target = {
        gatewayKey: quota.gateway!.key,
        quotaId: quota.id,
        recheckId: quota.gateway!.recheckId ?? "missing",
        configRevision: "1",
        authorize: () => true,
      };
      expect(await reader.recheck(options, { ...target, configRevision: "2" })).toBe("unsupported");
      expect(await reader.recheck(options, target)).toBe(quota.accountLabel === "one" ? "unavailable" : "unsupported");
    }
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(reader.snapshot(options).rows[0]).toMatchObject({ stale: false });
    expect(reader.snapshot(options).rows[3]).toMatchObject({
      updatedAt: 1000,
      stale: true,
      readError: "unavailable",
      windows: [{ usedPercent: 18 }],
    });
  });

  it("requires positive key permission twice and never treats a kept GET as write access", async () => {
    const reader = new MagpieQuotaReader();
    let readOnly: boolean | undefined;
    const calls: string[] = [];
    const options = {
      env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" },
      endpoints: [{ baseUrl: "https://one.invalid/v1", bearerToken: "fixture", supportsRecheck: true }],
      allowRecheck: true,
      refresh: true,
      fetchFn: async (url: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (path.endsWith("/me")) return Response.json({ readOnly });
        return Response.json([
          { provider: "codex", user: "first" },
          { provider: "codex", user: "second" },
        ]);
      },
    };
    await reader.read({ ...options, allowRecheck: false });
    expect(calls).toEqual(["GET /v1/magpie/quotas"]);
    for (const flag of [undefined, true, false]) {
      readOnly = flag;
      await reader.read(options);
      expect(reader.snapshot(options).rows.map((row) => !!row.gateway?.recheckId)).toEqual([
        flag === false,
        flag === false,
      ]);
    }
    const card = reader.snapshot(options).rows[0]!;
    readOnly = true;
    expect(
      await reader.recheck(options, {
        gatewayKey: card.gateway!.key,
        quotaId: card.id,
        recheckId: card.gateway!.recheckId!,
        authorize: () => true,
      }),
    ).toBe("access_denied");
    expect(calls.filter((call) => call.endsWith("/me"))).toHaveLength(4);
    expect(calls.some((call) => call.startsWith("POST"))).toBe(false);
    expect(reader.snapshot(options).rows[0]?.gateway?.recheckId).toBeUndefined();
  });

  it.each(["POST", "readback"])(
    "rejects a revoked grant during %s without committing the late result",
    async (stage) => {
      const reader = new MagpieQuotaReader();
      let allowed = true;
      let reads = 0;
      const options = {
        env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" },
        endpoints: [{ baseUrl: "http://localhost:3425", supportsRecheck: true }],
        allowRecheck: true,
        fetchFn: async (_url: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === "POST") {
            if (stage === "POST") allowed = false;
            return Response.json([]);
          }
          if (++reads === 2) allowed = false;
          return Response.json([{ provider: "codex", user: "one", windows: [{ used: reads * 10 }] }]);
        },
      };
      await reader.read(options);
      const row = reader.snapshot(options).rows[0]!;
      const request = {
        gatewayKey: row.gateway!.key,
        quotaId: row.id,
        recheckId: row.gateway!.recheckId!,
        authorize: async () => allowed,
      };
      expect(await reader.recheck(options, request)).toBe("access_denied");
      expect(reads).toBe(stage === "POST" ? 1 : 2);
      expect(reader.snapshot(options).rows[0]).toEqual(row);
    },
  );

  it("preserves the previous gateway when a malformed response would break the entire aggregate", async () => {
    const reader = new MagpieQuotaReader();
    let bad = false;
    const options = {
      env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" },
      endpoints: [{ baseUrl: "https://one.invalid" }, { baseUrl: "https://two.invalid" }],
      fetchFn: async (url: RequestInfo | URL) =>
        bad && String(url).includes("one.invalid")
          ? Response.json([{ provider: "codex", user: "one", resets: { count: 1e30 } }])
          : Response.json([{ provider: "codex", user: "one", windows: [{ used: bad ? 87 : 21 }] }]),
    };
    await reader.read(options);
    bad = true;
    await reader.read({ ...options, refresh: true });
    expect(reader.snapshot(options).rows).toMatchObject([
      { stale: true, readError: "unavailable", windows: [{ usedPercent: 21 }] },
      { stale: false, windows: [{ usedPercent: 87 }] },
    ]);
  });

  it("counts a shared balance once per gateway after restoring a failed card in either order", async () => {
    for (const field of ["creditsPool", "sharedBalance"]) {
      const reader = new MagpieQuotaReader();
      const card = (user: string, balance: number) => ({ provider: "codex", user, [field]: "common", balance });
      let now = 1000;
      let data: unknown[] = [card("A", 42), card("B", 42)];
      const options = {
        env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" },
        endpoints: [{ baseUrl: "https://one.invalid" }, { baseUrl: "https://two.invalid" }],
        fetchFn: async () => Response.json(data),
        now: () => now,
        refresh: true,
      };
      await reader.read(options);
      const first = reader.snapshot(options).rows;
      expect(first.map((row) => row.balanceDisplay)).toEqual(["$42.00", null, "$42.00", null]);
      const failed = { provider: "codex", user: "A", readError: "temporary" };
      for (data of [
        [card("B", 39), failed],
        [failed, card("B", 39)],
      ]) {
        now += 1000;
        await reader.read(options);
        const rows = reader.snapshot(options).rows;
        expect(rows.flatMap((row) => row.balanceDisplay ?? [])).toEqual(["$39.00", "$39.00"]);
        for (const old of first.filter((row) => row.balanceDisplay)) {
          expect(rows.find((row) => row.id === old.id)).toMatchObject({
            stale: true,
            readError: "unavailable",
            updatedAt: 1000,
            balanceDisplay: null,
          });
        }
      }
      data = [failed];
      await reader.read(options);
      expect(reader.snapshot(options).rows.map((row) => row.balanceDisplay)).toEqual(["$42.00", "$42.00"]);
    }
  });

  it("retains only the failed workspace when the order changes under one email", async () => {
    const reader = new MagpieQuotaReader();
    const row = (workspace: string, used: number) => ({
      provider: "codex",
      user: `same@example.invalid · ${workspace}`,
      windows: [{ used }],
    });
    const fetchFn = vi.fn(async () => Response.json([row("A", 21), row("B", 87)]));
    const options = {
      env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" },
      endpoints: [{ baseUrl: "https://one.invalid" }],
      fetchFn,
      now: () => 1000,
    };
    await reader.read(options);
    const first = reader.snapshot(options).rows;
    fetchFn.mockResolvedValueOnce(Response.json([row("B", 88), { ...row("A", 0), windows: [], error: "temporary" }]));
    await reader.read({ ...options, refresh: true });
    expect(reader.snapshot(options).rows).toMatchObject([
      { id: first[1]!.id, stale: false, windows: [{ usedPercent: 88 }] },
      { id: first[0]!.id, stale: true, readError: "unavailable", windows: [{ usedPercent: 21 }] },
    ]);
    fetchFn.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await reader.read({ ...options, refresh: true });
    expect(reader.snapshot(options).rows).toEqual([]);
    expect(reader.snapshot(options).failures.get(first[0]!.gateway!.key)).toBe("access_denied");
  });

  it("keeps the Spark reading independent of used or elapsed ordinary limits", () => {
    const now = Date.parse("2026-12-20T01:00:00Z");
    for (const ordinary of [{ used: 100 }, { used: 0, notReadSince: "2026-12-20T00:00:00Z" }]) {
      const [row] = parseMagpieQuotasPayload(
        [{ provider: "codex", windows: [ordinary, { lane: "Spark", used: 12 }] }],
        { now },
      );
      expect(quotaHeadroom(row!, now, "spark")).toMatchObject({ remaining: 88, exhausted: false, expired: false });
    }
  });

  it("keeps equal accounts on separate gateways stable and scopes app recovery to the default local gateway", async () => {
    const endpoints = [
      { baseUrl: "http://127.0.0.1:3425/v1", label: "Shared" },
      { baseUrl: "https://gateway.example.invalid/private-scope/v1?key=private-value", label: "Shared" },
      { baseUrl: "http://127.0.0.1:3425/private-scope/v1", label: "Shared" },
    ];
    const read = (refresh: boolean) =>
      fetchMagpieQuotas({
        env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" },
        endpoints,
        refresh,
        fetchFn: async (input) => {
          if (String(input).includes("127.0.0.1") !== refresh) await new Promise((resolve) => setTimeout(resolve, 20));
          return Response.json([
            {
              provider: "codex",
              user: "same@example.invalid",
              error: "Sign in again",
              gateway: { management: "local_magpie", origin: "http://127.0.0.1:3425" },
            },
          ]);
        },
      });
    const first = await read(false);
    const second = await read(true);
    expect(first).toHaveLength(3);
    expect(new Set(first.map((quota) => quota.id)).size).toBe(3);
    expect(new Set(first.map((quota) => quota.gateway?.key)).size).toBe(3);
    expect(first.map((quota) => quota.id)).toEqual(second.map((quota) => quota.id));
    expect(first.map((quota) => quota.gateway?.management)).toEqual(["local_magpie", undefined, undefined]);
    expect(first[1]?.gateway?.origin).toBe("https://gateway.example.invalid");
    expect(JSON.stringify(first)).not.toMatch(/private-scope|private-value/);
  });

  it("isolates credentials on one gateway, skips unsafe addresses and withholds upstream error details", async () => {
    const baseUrl = "http://127.0.0.1:3425/v1";
    const requests: string[] = [];
    const quotas = await fetchMagpieQuotas({
      env: { RAMULUS_ENABLE_LOCAL_DISCOVERY: "1", MAGPIE_ADDR: baseUrl },
      endpoints: [
        { baseUrl, credentialId: "first", bearerToken: "synthetic-one" },
        { baseUrl, credentialId: "second", bearerToken: "synthetic-two" },
        { baseUrl, credentialId: "second", bearerToken: "synthetic-two" },
        { baseUrl: "https://user:password@example.invalid" },
        { baseUrl: "file:///private" },
      ],
      fetchFn: async (_url, init) => {
        requests.push(new Headers(init?.headers).get("Authorization") ?? "anonymous");
        return Response.json([{ provider: "codex", user: "same", error: "offline /private?key=synthetic-one" }]);
      },
    });
    expect(requests).toEqual(["Bearer synthetic-one", "Bearer synthetic-two"]);
    expect(quotas.map((quota) => quota.status)).toEqual(["error", "error"]);
    expect(new Set(quotas.map((quota) => quota.id)).size).toBe(2);
    expect(new Set(quotas.map((quota) => quota.gatewayLabel)).size).toBe(2);
    expect(JSON.stringify(quotas)).not.toMatch(/private|synthetic|password/);
  });

  it("parses multi-account Magpie subscriptions, text-only lanes, expired sign-ins, and API balances", () => {
    const fixedNow = Date.UTC(2026, 11, 4, 11, 0, 0);
    const items = parseMagpieQuotasPayload(
      {
        data: [
          {
            provider: "codex",
            name: "Codex",
            kind: "subscription",
            plan: "pro",
            user: "alice@example.com",
            windows: [
              { name: "7 days", used: 2, remaining: 98, resetsAt: "2026-12-11T03:37:00+08:00" },
              { name: "Image generation", used: 0, remaining: 100, display: "Unknown", text: true },
            ],
            resets: { count: 1 },
            readAt: "2026-12-04T10:55:00Z",
          },
          {
            provider: "codex",
            name: "Codex",
            kind: "subscription",
            plan: "prolite",
            user: "bob@proton.me",
            active: false,
            windows: [{ name: "7 days", used: 32, remaining: 68, resetsAt: "2026-12-10T15:57:57+08:00" }],
            readAt: "2026-12-04T10:55:00Z",
          },
          {
            provider: "codex",
            name: "Codex",
            kind: "subscription",
            plan: "free",
            user: "bob@proton.me",
            active: false,
            on: false,
            windows: [{ name: "30 days", used: 0, remaining: 100, resetsAt: "2027-01-03T10:55:00Z" }],
            readAt: "2026-12-04T10:55:00Z",
          },
          {
            provider: "cursor",
            name: "Cursor",
            kind: "subscription",
            plan: "Free",
            user: "alice@example.com",
            windows: [
              { name: "Weekly", used: 0.52, remaining: 99.48, resetsAt: "2026-12-06T17:52:38.773Z" },
              { name: "On-demand", used: 0, remaining: 100, display: "$0.00", text: true },
            ],
            readAt: "2026-12-04T10:56:00Z",
          },
          {
            provider: "devin",
            name: "Devin",
            kind: "subscription",
            user: "alice@example.com · Acme",
            windows: [
              { name: "1 day", used: 0, remaining: 100, resetsAt: "2026-12-05T08:00:00Z" },
              { name: "7 days", used: 100, remaining: 0, resetsAt: "2026-12-06T08:00:00Z" },
            ],
            readAt: "2026-12-04T10:56:00Z",
          },
          {
            provider: "agy-cli",
            name: "Antigravity (local agy CLI)",
            kind: "subscription",
            user: "expired@example.com",
            error: "Antigravity sign-in has expired — sign in again",
            windows: [],
          },
          {
            provider: "deepseek",
            name: "DeepSeek",
            kind: "api",
            balance: 18.75,
            currency: "USD",
            windows: [],
          },
        ],
      },
      { now: fixedNow },
    );

    expect(items).toHaveLength(7);
    // Distinct IDs even when bob@proton.me has two plans
    expect(new Set(items.map((x) => x.id)).size).toBe(7);

    const codexPro = items[0]!;
    expect(codexPro).toMatchObject({
      executor: "codex",
      plan: "Pro",
      email: "alice@example.com",
      status: "active",
      resetCreditsAvailable: 1,
      gatewayLabel: "Magpie",
      source: "gateway_live",
    });
    // Useless "Unknown" text placeholder lane is dropped; real 7-day window kept.
    expect(codexPro.windows).toHaveLength(1);
    expect(codexPro.windows[0]).toMatchObject({ label: "7-day window", usedPercent: 2, textOnly: false });

    const grok = items.find((x) => x.executor === "grok")!;
    expect(grok.windows).toHaveLength(2);
    expect(grok.windows[1]).toMatchObject({ label: "On-demand", displayValue: "$0.00", textOnly: true });

    const devin = items.find((x) => x.executor === "devin")!;
    expect(devin).toMatchObject({
      email: "alice@example.com",
      orgOrWorkspace: "Acme",
      status: "rate_limited",
      ordinaryUsageAllowed: null,
    });
    expect(quotaHeadroom(devin, Date.parse("2026-12-07T08:00:00Z"))).toMatchObject({ expired: true, exhausted: false });

    const agyExpired = items.find((x) => x.executor === "agy")!;
    expect(agyExpired).toMatchObject({ status: "expired", ordinaryUsageAllowed: false });

    const deepseek = items.find((x) => x.executor === "deepseek")!;
    expect(deepseek).toMatchObject({ authKind: "api_key", balanceDisplay: "$18.75" });
  });

  it("normalizes all supported Magpie provider aliases including newer built-in CLIs and qwen-code", () => {
    const cases: Array<[string, string]> = [
      ["claude", "claude"],
      ["claude-code", "claude"],
      ["codex", "codex"],
      ["openai-codex", "codex"],
      ["grok", "grok"],
      ["grok-build", "grok"],
      ["xai", "grok"],
      ["cursor", "grok"],
      ["cursor-agent", "grok"],
      ["kiro", "kiro"],
      ["kiro-cli", "kiro"],
      ["kimi", "kimi"],
      ["kimi-code", "kimi"],
      ["moonshot", "kimi"],
      ["codebuddy", "codebuddy"],
      ["codebuddy-code", "codebuddy"],
      ["hermes", "hermes"],
      ["nous", "hermes"],
      ["hermes-agent", "hermes"],
      ["omp", "omp"],
      ["oh-my-pi", "omp"],
      ["goose", "goose"],
      ["cline", "cline"],
      ["pi", "pi"],
      ["opencode", "opencode"],
      ["qwen", "qwen-code"],
      ["qwen-code", "qwen-code"],
      ["deepseek-harness", "deepseek-harness"],
      ["dsh", "deepseek-harness"],
      ["deepseek", "deepseek"],
    ];
    for (const [raw, expected] of cases) {
      expect(normalizeMagpieProviderExecutor(raw)).toBe(expected);
    }
  });

  it("unifies live adapter readRateLimits, multi-accounts, isolated profiles, SecretVault, Magpie dedup, and stale native logs", async () => {
    const dir = makeTempDir("ramulus-usage-quotas-");
    const db = openDb(join(dir, "host.sqlite"));
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    let nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);

    const agyReadLimits = vi.fn(
      async (): Promise<RateLimitSummary> => ({
        ordinaryUsageAllowed: true,
        spendControlReached: null,
        updatedAt: nowMs,
        windows: [
          {
            id: "gemini-weekly",
            group: "Gemini Models",
            label: "7-day window",
            usedPercent: 81.5,
            resetsAt: nowMs + 4 * 86_400_000,
          },
        ],
      }),
    );

    const makeStubAdapter = (
      id: AgentAdapter["id"],
      name: string,
      readiness: Readiness,
      readRateLimits?: NonNullable<AgentAdapter["auth"]>["readRateLimits"],
    ): AgentAdapter => ({
      id,
      name,
      protocol: "Test",
      capabilities: () => ({
        permissionRequests: false,
        permissionModes: [],
        questions: false,
        plans: false,
        cancel: false,
        steer: false,
        resume: false,
        fork: false,
        modelCatalog: false,
      }),
      probe: async () => readiness,
      ...(readRateLimits ? { auth: { readRateLimits } } : {}),
      start: async () => {
        throw new Error("unused");
      },
      resume: async () => {
        throw new Error("unused");
      },
    });

    const adapters: AgentAdapter[] = [
      makeStubAdapter(
        "agy",
        "Antigravity",
        {
          status: "ready",
          version: "1.5.22",
          binary: "/usr/local/bin/agy",
          message: null,
          loginCommand: "agy acp --login",
          models: [],
          auth: {
            topology: "single-account",
            state: "authenticated",
            accounts: [
              {
                id: "agy-standby",
                provider: "google",
                source: "native_store",
                authKind: "subscription_oauth",
                status: "available",
                email: "standby@example.org",
                displayName: null,
                orgOrWorkspace: null,
                plan: null,
                endpoint: null,
                expiresAt: null,
                rateLimits: null,
                isActive: false,
              },
              {
                id: "agy-account",
                provider: "google",
                source: "native_store",
                authKind: "subscription_oauth",
                status: "active",
                email: null,
                displayName: "Antigravity Account",
                orgOrWorkspace: null,
                plan: "Google AI Ultra",
                endpoint: null,
                expiresAt: null,
                rateLimits: null,
                isActive: true,
              },
            ],
            activeAccountId: "agy-account",
            canSwitchAccount: false,
            canLogout: false,
            supportsIsolatedProfiles: true,
            methods: [],
            manualCommand: "agy acp --login",
            lastCheckedAt: nowMs - 10_000,
          },
        },
        agyReadLimits,
      ),
      makeStubAdapter("claude", "Claude Code", {
        status: "ready",
        version: "2.1.334",
        binary: "/usr/local/bin/claude",
        message: null,
        loginCommand: "claude auth login",
        models: [],
        auth: {
          topology: "single-account",
          state: "authenticated",
          accounts: [
            {
              id: "zs@outlook.com",
              provider: "anthropic",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              email: "zs@outlook.com",
              displayName: "zs@outlook.com",
              orgOrWorkspace: "Personal Org",
              plan: "Pro",
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: true,
            },
          ],
          activeAccountId: "zs@outlook.com",
          canSwitchAccount: false,
          canLogout: true,
          supportsIsolatedProfiles: true,
          methods: [],
          manualCommand: "claude auth login",
          lastCheckedAt: nowMs - 10_000,
        },
      }),
      makeStubAdapter("grok", "Grok Build", {
        status: "ready",
        version: "1.0.97",
        binary: "/usr/local/bin/grok",
        message: null,
        loginCommand: "grok login",
        models: [],
        auth: {
          topology: "multi-provider",
          state: "authenticated",
          accounts: [
            {
              id: "alice@example.com",
              provider: "xai",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              email: "alice@example.com",
              displayName: "alice@example.com",
              orgOrWorkspace: null,
              plan: null,
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: true,
            },
          ],
          activeAccountId: "alice@example.com",
          canSwitchAccount: false,
          canLogout: false,
          supportsIsolatedProfiles: true,
          methods: [],
          manualCommand: "grok login",
          lastCheckedAt: nowMs - 10_000,
        },
      }),
      makeStubAdapter("opencode", "OpenCode", {
        status: "ready",
        version: "2.3.2",
        binary: "/usr/local/bin/opencode",
        message: null,
        loginCommand: "opencode auth login",
        models: [],
        auth: {
          topology: "multi-provider",
          state: "authenticated",
          accounts: [
            {
              id: "oc-1",
              provider: "anthropic",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              email: null,
              displayName: "Anthropic (OAuth)",
              orgOrWorkspace: null,
              plan: null,
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: true,
            },
            {
              id: "oc-2",
              provider: "openrouter",
              source: "native_store",
              authKind: "api_key",
              status: "active",
              email: null,
              displayName: "OpenRouter (API key)",
              orgOrWorkspace: null,
              plan: null,
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: false,
            },
          ],
          activeAccountId: "oc-1",
          canSwitchAccount: false,
          canLogout: true,
          supportsIsolatedProfiles: true,
          methods: [],
          manualCommand: "opencode auth login",
          lastCheckedAt: nowMs - 10_000,
        },
      }),
    ];

    const executors = new Executors(adapters, repo, { now: () => nowMs });
    await executors.refresh();

    // Seed isolated profile + SecretVault credentials (including one mcp_secret that must be skipped, and one Magpie gateway)
    const profileDir = join(dir, "profile-agy-work");
    mkdirSync(profileDir, { recursive: true });
    repo.write(() => {
      repo.saveAgentProfile({
        id: "prof_agy_work",
        executor: "agy",
        name: "Work Antigravity",
        mode: "managed",
        directory: profileDir,
        clonedFromDefault: false,
        envOverrides: {},
        lastAccountSummary: {
          id: "agy-work",
          provider: "google",
          source: "isolated_profile",
          authKind: "subscription_oauth",
          status: "active",
          email: "work@company.com",
          displayName: "work@company.com",
          orgOrWorkspace: "Company",
          plan: "Google AI Pro",
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        },
        createdAt: nowMs - 60_000,
        updatedAt: nowMs - 60_000,
      });
      repo.saveVaultCredential({
        id: "cred_magpie",
        label: "Magpie Local Gateway",
        kind: "custom_gateway",
        provider: "magpie",
        hint: "local",
        baseUrl: "http://127.0.0.1:3425/v1",
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: nowMs,
        usedBy: [],
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      repo.saveVaultCredential({
        id: "cred_magpie_offline",
        label: "Magpie Local Gateway",
        kind: "custom_gateway",
        provider: "magpie",
        hint: "offline",
        baseUrl: "https://offline.example.invalid/v1?key=private-query",
        region: null,
        headerNames: [],
        verifyStatus: "invalid",
        lastVerifyError: "Authorization rejected private-auth",
        lastVerifiedAt: nowMs,
        usedBy: [],
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      repo.saveVaultCredential({
        id: "cred_or",
        label: "OpenRouter Direct",
        kind: "api_key",
        provider: "openrouter",
        hint: "sk-or-...1234",
        baseUrl: "https://openrouter.ai/api/v1",
        region: null,
        headerNames: [],
        verifyStatus: "unverified",
        lastVerifiedAt: null,
        usedBy: [],
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      repo.saveVaultCredential({
        id: "cred_mcp",
        label: "GitHub MCP Token",
        kind: "mcp_secret",
        provider: "github",
        hint: "ghp_...9999",
        baseUrl: null,
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: nowMs,
        usedBy: [],
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    });

    // Write a STALE Codex native log whose 7-day window ALREADY RESET 3 days ago at 100%!
    const codexSessions = join(dir, "codex-sessions");
    mkdirSync(codexSessions, { recursive: true });
    const expiredResetSec = Math.floor((nowMs - 3 * 86_400_000) / 1000);
    writeFileSync(
      join(codexSessions, "stale-session.jsonl"),
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(nowMs - 4 * 86_400_000).toISOString(),
        payload: {
          type: "token_count",
          info: { total_token_usage: { total_tokens: 1000, input_tokens: 800, output_tokens: 200 } },
          rate_limits: {
            allowed: false,
            primary: { used_percent: 100, window_minutes: 10080, resets_at: expiredResetSec },
          },
        },
      }),
      "utf8",
    );

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("offline.example.invalid")) return new Response(null, { status: 503 });
      if (url.includes("/v1/magpie/quotas")) {
        return Response.json({
          data: [
            { provider: "codex", kind: "subscription", user: "Demo", lapsed: "expired" },
            {
              provider: "cursor",
              name: "Cursor",
              kind: "subscription",
              plan: "Free",
              user: "alice@example.com",
              windows: [
                { name: "Weekly", used: 0.5, remaining: 99.5, resetsAt: new Date(nowMs + 86_400_000).toISOString() },
                { name: "On-demand", used: 0, remaining: 100, display: "$0.00", text: true },
              ],
              readAt: new Date(nowMs).toISOString(),
            },
            // Lapsed Magpie Claude must NOT overwrite healthy native Claude; both remain visible cleanly.
            {
              provider: "claude",
              name: "Claude Code",
              kind: "subscription",
              plan: "pro",
              user: "zs@outlook.com",
              error: "Claude Code is no longer signed in; sign in again in magpie",
              windows: [],
            },
            // Two distinct Devin team accounts from Magpie
            {
              provider: "devin",
              name: "Devin",
              kind: "subscription",
              user: "alice@example.com · Acme",
              windows: [
                { name: "7 days", used: 100, remaining: 0, resetsAt: new Date(nowMs + 86_400_000).toISOString() },
              ],
              readAt: new Date(nowMs).toISOString(),
            },
            {
              provider: "devin",
              name: "Devin",
              kind: "subscription",
              user: "alice@example.com · Core",
              active: false,
              windows: [
                { name: "7 days", used: 15, remaining: 85, resetsAt: new Date(nowMs + 86_400_000).toISOString() },
              ],
              readAt: new Date(nowMs).toISOString(),
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    });

    const usage = new UsageAnalyticsService({
      db,
      repo,
      executors,
      nativeRoots: [{ source: "codex", rootPath: codexSessions }],
      fetchFn: mockFetch as unknown as typeof fetch,
      now: () => nowMs,
    });

    const report = await usage.getSummary("30d");

    // 1. Antigravity live readRateLimits was ACTUALLY invoked (both native + isolated profile!)
    expect(agyReadLimits).toHaveBeenCalledTimes(1);
    expect(agyReadLimits).toHaveBeenCalledWith(expect.anything(), undefined, expect.anything(), { background: true });
    const agyNative = report.quotas.find((q) => q.id === "native:agy:agy-account");
    expect(agyNative).toMatchObject({ plan: "Google AI Ultra", source: "live_probe", status: "active" });
    expect(report.quotas.find((q) => q.id === "native:agy:agy-standby")).toMatchObject({
      windows: [],
      status: "available",
    });
    expect(agyNative?.windows[0]).toMatchObject({ group: "Gemini Models", usedPercent: 81.5 });

    const agyProfile = report.quotas.find((q) => q.profileId === "prof_agy_work");
    expect(agyProfile).toMatchObject({
      profileName: "Work Antigravity",
      plan: "Google AI Pro",
      source: "isolated_profile",
    });

    const grokCards = report.quotas.filter((q) => q.executor === "grok");
    expect(grokCards).toHaveLength(2);
    const gateway = grokCards.find((card) => card.source === "gateway_live");
    expect(gateway).toMatchObject({ plan: "Free", gatewayLabel: "Magpie" });
    expect(gateway?.windows).toHaveLength(2);
    expect(grokCards.find((card) => card !== gateway)).toMatchObject({ gatewayLabel: null, email: gateway?.email });

    // 4. Native healthy Claude stays active while lapsed Magpie Claude surfaces separately as expired
    const claudeCards = report.quotas.filter((q) => q.executor === "claude");
    expect(claudeCards).toHaveLength(2);
    expect(claudeCards.some((c) => c.status === "active" && c.gatewayLabel === null)).toBe(true);
    expect(claudeCards.some((c) => c.status === "expired" && c.gatewayLabel === "Magpie")).toBe(true);

    // 5. Both OpenCode accounts surfaced (not just activeAccount[0]!)
    const ocCards = report.quotas.filter((q) => q.executor === "opencode");
    expect(ocCards).toHaveLength(2);
    expect(ocCards.map((c) => c.authKind).sort()).toEqual(["api_key", "subscription_oauth"]);

    // 6. Both Devin Magpie accounts surfaced with distinct IDs
    const devinCards = report.quotas.filter((q) => q.executor === "devin");
    expect(devinCards).toHaveLength(2);
    expect(new Set(devinCards.map((d) => d.id)).size).toBe(2);
    expect(devinCards.find((d) => d.orgOrWorkspace === "Acme")?.status).toBe("rate_limited");
    expect(devinCards.find((d) => d.orgOrWorkspace === "Core")?.status).toBe("available");

    // 7. SecretVault OpenRouter included; mcp_secret skipped; Magpie vault skipped because expanded
    expect(report.quotas.some((q) => q.id === "vault:cred_or" && q.authKind === "api_key")).toBe(true);
    expect(report.quotas.some((q) => q.id === "vault:cred_mcp")).toBe(false);
    expect(report.quotas.some((q) => q.id === "vault:cred_magpie")).toBe(false);
    expect(report.quotas.find((q) => q.id === "vault:cred_magpie_offline")?.status).toBe("error");
    expect(report.quotas.find((q) => q.id === "vault:cred_or")?.status).toBe("unknown");
    expect(JSON.stringify(report.quotas)).not.toMatch(/private-query|private-auth/);

    // 8. Pure-Ramulus default: getQuotas() never crawls external CLI JSONL logs on disk
    const staleCodex = report.quotas.find((q) => q.executor === "codex" && q.source === "native_log");
    expect(staleCodex).toBeUndefined();
    const mixed = await usage.getSummary("all", { source: "all" });
    const codex = mixed.quotas.filter((q) => q.executor === "codex");
    expect(codex).toHaveLength(2);
    expect(codex.find((q) => q.source === "gateway_live")).toMatchObject({ status: "expired", windows: [] });
    expect(codex.find((q) => q.source === "native_log")).toMatchObject({ stale: true, status: "unknown" });

    // 9. Caching: second passive call within 60s reuses live cache; refresh=true re-probes live!
    expect(await usage.getQuotas()).toEqual(report.quotas);
    await usage.getSummary("30d");
    expect(agyReadLimits).toHaveBeenCalledTimes(1);
    const refreshed = await usage.getSummary("30d", { refresh: true });
    expect(refreshed.quotas.find((quota) => quota.profileId === "prof_agy_work")?.source).toBe("live_probe");
    expect(agyReadLimits).toHaveBeenCalledTimes(3);
    expect(agyReadLimits).toHaveBeenCalledWith(expect.anything(), undefined, expect.anything(), { background: false });
    expect(mockFetch.mock.calls.some((c) => String(c[0]).includes("refresh=1"))).toBe(false);

    // 10. Aborting one caller mid-flight MUST NOT poison the shared live quota cache for concurrent/next callers!
    nowMs += 120_000; // expire 60s cache
    const slowFetch = vi.fn(async (input: RequestInfo | URL) => {
      await new Promise((res) => setTimeout(res, 40));
      return mockFetch(input);
    });
    const usage2 = new UsageAnalyticsService({
      db,
      repo,
      executors,
      enableNativeScan: false,
      fetchFn: slowFetch as unknown as typeof fetch,
      now: () => nowMs,
    });
    const ctrl1 = new AbortController();
    const first = usage2.getSummary("30d", { signal: ctrl1.signal });
    setTimeout(() => ctrl1.abort(), 5);
    await expect(first).rejects.toThrow();
    const second = await usage2.getSummary("30d");
    expect(second.quotas.some((q) => q.executor === "devin" && q.source === "gateway_live")).toBe(true);

    db.close();
  });
});
