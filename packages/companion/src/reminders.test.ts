import {
  CompanionNotificationRule,
  CompanionTriggerRule,
  HostCompanionQuietHours,
  nextOccurrence,
  Schedule,
} from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  companionNotificationPolicy,
  companionPlanState,
  companionQuietMode,
  companionQuietPreview,
} from "./reminders.ts";

const defaults = { quietHours: HostCompanionQuietHours.parse({}) };
const normal = { quiet: false, quietHoursOverride: "inherit" } as const;
const now = Date.parse("2026-12-29T17:00:00Z");

describe("Companion quiet hours at the next scheduled occurrence", () => {
  it.each([
    ["UTC", "23:00", "08:00", false],
    ["Asia/Singapore", "07:00", "16:00", true],
  ] as const)("matches dispatch at 09:00 in %s", (zone, start, end, conflict) => {
    const at = nextOccurrence({ kind: "daily", hour: 9, minute: 0 }, zone, now);
    expect(companionQuietMode(defaults, normal, at)).toBe(conflict ? "scheduled" : null);
    expect(companionQuietPreview(defaults, normal, at, zone)).toMatchObject({
      time: "09:00",
      start,
      end,
      conflict,
      timeZone: "UTC",
    });
  });

  it("handles cross-midnight windows, half-hour zones, manual priority, and a disabled schedule", () => {
    const custom = { quietHours: { enabled: true, start: "21:30", end: "06:15", timeZone: "Asia/Kolkata" } };
    const at = Date.parse("2026-12-29T16:00:00Z");
    expect(companionQuietMode(custom, normal, at - 1)).toBe(null);
    expect(companionQuietMode(custom, normal, at)).toBe("scheduled");
    expect(companionQuietPreview(custom, normal, at, "Asia/Singapore")).toMatchObject({
      start: "00:00",
      end: "08:45",
      conflict: true,
    });
    expect(companionQuietMode(custom, normal, Date.parse("2026-12-30T00:45:00Z"))).toBe(null);
    for (const settings of [
      { ...custom.quietHours, enabled: false },
      { ...custom.quietHours, end: "21:30" },
    ]) {
      expect(companionQuietPreview({ quietHours: settings }, normal, at, "UTC")).toBe(null);
      expect(companionQuietMode({ quietHours: settings }, normal, at)).toBe(null);
      expect(
        companionQuietPreview({ quietHours: settings }, { quiet: true, quietHoursOverride: "off" }, at, "UTC"),
      ).toBe("manual");
      expect(companionQuietMode({ quietHours: settings }, { quiet: false, quietHoursOverride: "on" }, at)).toBe(
        "manual",
      );
    }
    expect(companionQuietPreview(custom, { ...normal, quietHoursOverride: "off" }, at, "UTC")).toBe(null);
  });

  it("converts daylight saving boundaries using the occurrence date and the same invalid-zone fallback as dispatch", () => {
    const custom = { quietHours: { enabled: true, start: "23:00", end: "02:30", timeZone: "America/New_York" } };
    const spring = Date.parse("2026-03-08T06:00:00Z");
    expect(companionQuietPreview(custom, normal, spring, "UTC")).toMatchObject({
      start: "04:00",
      end: "07:00",
      conflict: true,
    });
    expect(companionQuietMode(custom, normal, Date.parse("2026-03-08T07:00:00Z"))).toBe(null);
    const invalid = { quietHours: { ...custom.quietHours, timeZone: "Wrong/Zone" } };
    expect(companionQuietPreview(invalid, normal, spring, "UTC")).toMatchObject({ timeZone: "UTC", conflict: false });
  });
});

it("matches scoped Plan identities only for the same Companion and an active schedule", () => {
  const source = {
    type: "schedule",
    scheduleId: "plan",
    timeZone: "UTC",
    cadence: { kind: "daily", hour: 9, minute: 0 },
    missedPolicy: "skip",
  };
  const rule = CompanionTriggerRule.parse({
    triggerId: "trigger",
    companionId: "east~one",
    slug: "brief",
    title: "Brief",
    enabled: true,
    health: "ready",
    source,
    yamlRelPath: "triggers/brief.yaml",
    updatedAt: 1,
  });
  const plan = Schedule.parse({
    ...source,
    id: "east~plan",
    title: "Brief",
    target: { kind: "companion_trigger", companionId: "east~one", triggerId: "east~trigger" },
    workspaceId: null,
    revision: 1,
    enabled: true,
    executionAuthorized: true,
    calendarVersion: 1,
    nextAt: now,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
  });
  expect(companionPlanState(rule, plan)).toBe("ready");
  expect(companionPlanState({ ...rule, companionId: "west~one" }, plan)).toBe("unavailable");
  expect(companionPlanState(rule, { ...plan, id: "east~another" })).toBe("unavailable");
  expect(companionPlanState(rule, { ...plan, deletedAt: now })).toBe("unavailable");
  expect(companionPlanState(rule, { ...plan, nextAt: null })).toBe("unscheduled");
  expect(companionPlanState({ ...rule, enabled: false }, { ...plan, nextAt: null })).toBe("disabled");
});

describe("Companion notification precedence", () => {
  const make = (companionId: string | null, mode: CompanionNotificationRule["mode"]) =>
    CompanionNotificationRule.parse({ ruleId: companionId ?? "global", companionId, mode });
  it("selects by scoped owner in any order and re-evaluates inheritance", () => {
    const global = make(null, "always");
    const own = make("a~primary", "silent_inbox");
    const other = make("b~primary", "always");
    for (const rules of [[global, other, own], [own, global, other], [own]]) {
      expect(companionNotificationPolicy("a~primary", rules)).toMatchObject({
        muted: true,
        inherits: false,
        effective: own,
      });
      expect(companionNotificationPolicy("b~primary", rules).muted).toBe(false);
    }
    expect(companionNotificationPolicy("a~primary", [other, make("a~primary", "inherit"), global])).toMatchObject({
      muted: false,
      inherits: true,
      effective: global,
    });
    expect(
      companionNotificationPolicy("a~primary", [make(null, "silent_inbox"), make("a~primary", "inherit")]),
    ).toMatchObject({ muted: true, inherits: true });
    expect(companionNotificationPolicy("a~primary", [])).toMatchObject({ muted: false, inherits: true });
  });

  it("never pairs a Host webhook credential with a different Companion URL", () => {
    const own = { ...make("a", "inherit"), outboundWebhookUrl: "https://example.test/own" };
    const global = {
      ...make(null, "inherit"),
      outboundWebhookUrl: "https://example.test/host",
      outboundWebhookCredentialId: "private",
      outboundWebhookVerified: true,
    };
    expect(companionNotificationPolicy("a", [global, own]).effective).toEqual(own);
  });
});
