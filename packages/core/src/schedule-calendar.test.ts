import { describe, expect, it } from "vitest";
import {
  canonicalScheduleTimeZone,
  nextOccurrence,
  previousOccurrence,
  upcomingOccurrences,
} from "./schedule-calendar.ts";

describe("schedule calendar", () => {
  it("omits a nonexistent minute when New York springs forward", () => {
    const daily = { kind: "daily", hour: 2, minute: 30 } as const;
    expect(upcomingOccurrences(daily, "America/New_York", Date.parse("2026-03-07T08:00:00Z"))).toEqual([
      Date.parse("2026-03-09T06:30:00Z"),
      Date.parse("2026-03-10T06:30:00Z"),
      Date.parse("2026-03-11T06:30:00Z"),
    ]);
  });

  it("selects only the first instant of a repeated local minute", () => {
    const hourly = { kind: "hourly", minute: 30 } as const;
    const zone = "America/New_York";
    const first = Date.parse("2026-11-01T05:30:00Z");
    expect(nextOccurrence(hourly, zone, Date.parse("2026-11-01T05:00:00Z"))).toBe(first);
    expect(nextOccurrence(hourly, zone, first)).toBe(Date.parse("2026-11-01T07:30:00Z"));
    expect(previousOccurrence(hourly, zone, Date.parse("2026-11-01T06:15:00Z"))).toBe(first);
  });

  it("reaches the next weekday across a DST weekend and rejects fixed offsets", () => {
    const weekdays = { kind: "weekdays", hour: 2, minute: 30 } as const;
    const next = nextOccurrence(weekdays, "America/New_York", Date.parse("2026-03-06T15:00:00Z"));
    expect(next).toBe(Date.parse("2026-03-09T06:30:00Z"));
    expect(() => canonicalScheduleTimeZone("+08:00")).toThrow(RangeError);
  });
});
