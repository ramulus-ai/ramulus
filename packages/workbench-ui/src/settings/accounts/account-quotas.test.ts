import { type AgentProfile, UsageExecutorQuota } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { translate } from "@ramulus/i18n/runtime";
import { describe, expect, it } from "vitest";
import type { T } from "../../i18n.tsx";
import {
  accountLimits,
  accountQuotaResource,
  accountQuotasFromReport,
  accountVaultResource,
  gatewayRecheckRequest,
  quotaNativeAccount,
  quotaPercent,
  quotaProfile,
  quotaReadNote,
  quotaResetTime,
  quotaSummary,
  quotaWindowScope,
  quotaWindowValue,
  sharedBalanceLabel,
} from "./account-quotas.ts";

const card = UsageExecutorQuota.parse({
  id: "one",
  executor: "codex",
  executorLabel: "Codex",
  source: "live_probe",
  windows: [
    { id: "a", label: "5-hour window", usedPercent: 99.96, scope: "ordinary" },
    { id: "b", label: "5-hour window", usedPercent: 100, modelFamily: "spark", group: "Spark" },
    { id: "c", label: "Extras", usedPercent: 100, aside: true },
  ],
});

describe("account quota projections", () => {
  it.each([accountQuotaResource, accountVaultResource])(
    "isolates %s by Host, data epoch and grant even without a Host directory",
    (resource) => {
      expect(resource().staleTimeMs).toBe(30_000);
      const key = (grantId: string, hostId = "same", dataEpoch = "epoch") =>
        resource(undefined, { scopeForResource: () => ({ hostId, dataEpoch, grantId }) }).key;
      expect(
        new Set([key("reader"), key("operator"), key("reader", "other"), key("reader", "same", "reset")]).size,
      ).toBe(4);
    },
  );

  it("defaults to passive reads even for a locally managed gateway and projects only a scoped capability", () => {
    const gateway = { key: "g", origin: "http://localhost", management: "local_magpie" as const };
    const row = { ...card, gateway, source: "gateway_live" as const, configRevision: "v2" };
    expect(gatewayRecheckRequest(row)).toBeNull();
    const allowed = { ...row, gateway: { ...gateway, recheckId: "approval" } };
    expect(gatewayRecheckRequest({ ...allowed, source: "native_log" })).toBeNull();
    expect(gatewayRecheckRequest(allowed)).toEqual({
      gatewayKey: "g",
      quotaId: card.id,
      configRevision: "v2",
      recheckId: "approval",
    });
  });

  it("cannot prime account quotas from a mixed report or a native log", () => {
    const mixed = [card, { ...card, source: "native_log" as const }];
    expect(accountQuotasFromReport("all", mixed)).toBeNull();
    expect(accountQuotasFromReport("native", mixed)).toBeNull();
    expect(accountQuotasFromReport("ramulus", mixed)).toEqual([card]);
    const direct = [card];
    expect(accountQuotasFromReport("ramulus", direct)).toBe(direct);
    expect(mixed).toHaveLength(2);
  });

  it("shows only the reset that clears every blocking window for this model", () => {
    const i18n = createI18n("en");
    const t: T = (key, values) => translate(i18n, key, values);
    const window = { label: "5h", usedPercent: 100 };
    const windows = [
      { ...window, resetsAt: 60_000 },
      { ...window, resetsAt: 120_000 },
      { ...window, modelFamily: "spark" as const, resetsAt: 180_000 },
    ];
    expect(quotaSummary(t, "en", { windows }, "standard", 1).reset).toBe(quotaResetTime("en", 120_000));
    expect(quotaSummary(t, "en", { windows: [...windows, window] }, "standard", 1).reset).toBeNull();
  });
  it.each(["en", "zh-CN"] as const)("renders sub-percent, unread, deferred and shared observations in %s", (locale) => {
    const i18n = createI18n(locale);
    const t: T = (key, values) => translate(i18n, key, values);
    const ordinary = quotaSummary(t, locale, card, "standard");
    expect(ordinary.remaining).toBeCloseTo(0.04);
    expect(ordinary.text).toContain("<1%");
    expect(quotaPercent(99.96, locale)).not.toBe("100%");
    expect(quotaSummary(t, locale, card, "spark").exhausted).toBe(true);
    expect(quotaWindowScope(t, card.windows[2]!)).toBe(t("quotaObservation.extra"));
    const unread = { ...card.windows[0]!, notReadSince: 100, usedPercent: 0 };
    expect(quotaWindowValue(t, locale, unread)).toBe(t("quotaObservation.unread"));
    expect(quotaSummary(t, locale, { windows: [unread] }).remaining).toBeNull();
    expect(quotaWindowValue(t, locale, { ...card.windows[0]!, amount: 10, limit: 30, unit: "credits" })).toBe(
      "10 / 30 credits",
    );
    expect(quotaWindowValue(t, locale, { ...card.windows[0]!, balance: 2.5, unit: "USD" })).toBe("2.5 USD");
    expect(quotaReadNote(t, { ...card, readDeferred: true })).toBe(t("quotaObservation.deferred"));
    expect(quotaReadNote(t, { ...card, readError: "unavailable" })).toBe(t("quotaObservation.failed"));
    expect(sharedBalanceLabel(t, { ...card, creditsPool: "one" })).toBe(t("quotaObservation.shared"));
  });

  it.each(["en", "zh-CN"] as const)("keeps count and balance units in the %s summary and details", (locale) => {
    const i18n = createI18n(locale);
    const t: T = (key, values) => translate(i18n, key, values);
    const window = { label: "Quota", usedPercent: 100, textOnly: true, resetsAt: 90_000 };
    const cases = [
      [{ amount: 45, limit: 45, unit: "requests" }, "45 / 45 requests"],
      [{ amount: 0, limit: 45, unit: "requests" }, "0 / 45 requests"],
      [{ limit: 45, unit: "requests" }, "— / 45 requests"],
      [{ amount: 15, unit: "credits" }, "15 credits"],
      [{ balance: 12.52, unit: "USD" }, "12.52 USD"],
      [{ balance: 0, unit: "USD" }, "0 USD"],
      [{ displayValue: "Enterprise" }, "Enterprise"],
      [{ unlimited: true }, t("quotaObservation.unlimited")],
    ] as const;
    for (const [fields, value] of cases) {
      const item = { ...window, ...fields };
      expect(quotaWindowValue(t, locale, item)).toBe(value);
      expect(quotaSummary(t, locale, { windows: [item] }, null, 1)).toEqual({
        text: `Quota · ${value}`,
        remaining: null,
        reset: quotaResetTime(locale, 90_000),
        expired: false,
        exhausted: false,
      });
    }
    expect(quotaSummary(t, locale, { windows: [window] }, null, 1).text).toBe(t("accountChoice.unknownQuota"));
  });

  it("ignores stale and unrelated display values and keeps numeric headroom authoritative", () => {
    const i18n = createI18n("en");
    const t: T = (key, values) => translate(i18n, key, values);
    const count = { label: "Daily", textOnly: true, amount: 3, limit: 5, usedPercent: 0, unit: "requests" };
    const now = 1_000;
    const elapsed = { ...count, resetsAt: now };
    const unread = { ...count, notReadSince: now };
    const exclusive = { ...count, modelIds: ["pro"] };
    const spark = { ...count, modelFamily: "spark" as const };
    const unknown = t("accountChoice.unknownQuota");
    for (const item of [exclusive, spark, { ...count, modelIds: [] }, { ...count, scope: "unknown" as const }]) {
      expect(quotaSummary(t, "en", { windows: [item] }, "standard", now).text).toBe(unknown);
      expect(quotaSummary(t, "en", { windows: [item] }, null, now).text).toBe(unknown);
    }
    const ordinary = { ...count, scope: "ordinary" as const, amount: 1 };
    expect(quotaSummary(t, "en", { windows: [ordinary, exclusive] }, "pro", now).text).toContain("3 / 5 requests");
    expect(quotaSummary(t, "en", { windows: [ordinary, exclusive] }, "standard", now).text).toContain("1 / 5 requests");
    expect(quotaSummary(t, "en", { windows: [spark] }, "codex-spark", now).text).toContain("3 / 5 requests");
    expect(quotaSummary(t, "en", { windows: [elapsed] }, null, now)).toMatchObject({
      text: t("usage.quotasStatusStale"),
      expired: true,
      reset: null,
    });
    expect(quotaSummary(t, "en", { windows: [unread] }, null, now).text).toBe(t("quotaObservation.unread"));
    const windows = [elapsed, unread, exclusive, { label: "Wallet", usedPercent: 0, balance: 15, unit: "USD" }];
    expect(quotaSummary(t, "en", { windows }, "standard", now).text).toBe("Wallet · 15 USD");
    expect(quotaSummary(t, "en", { windows, stale: true }, "standard", now).expired).toBe(true);
    expect(quotaSummary(t, "en", { windows, balanceDisplay: "12 USD" }, "standard", now).text).toBe("12 USD");
    const numeric = [
      { label: "5-hour window", usedPercent: 61 },
      { label: "7-day window", usedPercent: 28 },
    ];
    const summary = quotaSummary(t, "en", { windows: [...windows, ...numeric] }, "standard", now);
    expect(summary.remaining).toBe(39);
    expect(summary.text).toContain("39%");
    expect(summary.expired).toBe(false);
  });

  it("ignores a stale profile revision, same-label account swaps and anonymous logs", () => {
    const profile: AgentProfile = {
      id: "profile",
      executor: "codex",
      configRevision: "now",
      name: "Same",
      directory: "fake",
      mode: "managed",
      envOverrides: {},
      clonedFromDefault: false,
      updatedAt: 1,
      createdAt: 1,
      lastAccountSummary: {
        id: "A",
        provider: "openai",
        isActive: true,
        source: "isolated_profile",
        status: "active",
        authKind: "subscription_oauth",
        email: null,
        displayName: "Same",
        orgOrWorkspace: null,
        endpoint: null,
        plan: null,
        expiresAt: null,
        rateLimits: null,
      },
    };
    const quota = { ...card, profileId: profile.id, configRevision: "now", provider: "openai", profileAccountId: "A" };
    expect(quotaProfile(quota, [profile])).toBe(profile);
    const recent = {
      ...profile.lastAccountSummary!,
      rateLimits: { updatedAt: Date.now(), windows: [], ordinaryUsageAllowed: true, spendControlReached: false },
    };
    expect(accountLimits(recent, undefined, profile)).toBe(recent.rateLimits);
    expect(accountLimits(recent, null, profile)).toBeNull();
    for (const readError of ["access_denied", "identity_changed"] as const) {
      expect(accountLimits(recent, { ...quota, updatedAt: 1, readError }, profile)).toBeNull();
    }
    expect(quotaProfile({ ...quota, configRevision: "previous" }, [profile])).toBeNull();
    expect(accountLimits(profile.lastAccountSummary, { ...quota, profileAccountId: "B" }, profile)).toBeNull();
    expect(
      quotaNativeAccount({ ...card, source: "native_log", provider: "openai", nativeAccountId: "A" }, [
        { ...profile.lastAccountSummary!, source: "native_store" },
      ]),
    ).toBeUndefined();
  });
});
