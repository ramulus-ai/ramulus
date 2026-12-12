import type { ScheduleCadence } from "./scheduling.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string) {
  let value = formatters.get(timeZone);
  if (!value) {
    value = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    if (formatters.size >= 64) formatters.clear();
    formatters.set(timeZone, value);
  }
  return value;
}

function localMinute(instant: number, format: Intl.DateTimeFormat): number {
  let year: number | undefined;
  let month: number | undefined;
  let date: number | undefined;
  let hours: number | undefined;
  let minutes: number | undefined;
  for (const { type, value } of format.formatToParts(instant)) {
    if (type === "year") year = Number(value);
    else if (type === "month") month = Number(value);
    else if (type === "day") date = Number(value);
    else if (type === "hour") hours = Number(value);
    else if (type === "minute") minutes = Number(value);
  }
  if (year === undefined || month === undefined || date === undefined || hours === undefined || minutes === undefined)
    throw new RangeError("Expected calendar components");
  return Date.UTC(year, month - 1, date, hours, minutes);
}

export function canonicalScheduleTimeZone(value: string): string {
  // Offset strings do not describe the calendar's daylight-saving transitions.
  if (/^[+-]/.test(value)) throw new RangeError("Expected an IANA time zone");
  return formatter(value).resolvedOptions().timeZone;
}

export function scheduleLocalTimestamp(instant: number, timeZone: string) {
  const local = localMinute(instant, formatter(timeZone));
  return {
    scheduledLocalTime: new Date(local).toISOString().slice(0, 16),
    utcOffsetMinutes: (local - Math.floor(instant / minute) * minute) / minute,
  };
}

function utcAt(local: number, format: Intl.DateTimeFormat, offsets: readonly number[]): number | null {
  let earliest = Infinity;
  for (const offset of offsets) {
    const instant = local - offset;
    if (instant < earliest && localMinute(instant, format) === local) earliest = instant;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

function matchesDay(local: number, cadence: ScheduleCadence): boolean {
  if (cadence.kind !== "weekly" && cadence.kind !== "weekdays") return true;
  const weekday = new Date(local).getUTCDay();
  return cadence.kind === "weekly" ? weekday === cadence.weekday : weekday !== 0 && weekday !== 6;
}

/** Iterate a bounded number of calendar periods. Repeated local times use their first UTC instant. */
function occurrence(cadence: ScheduleCadence, timeZone: string, anchor: number, direction: 1 | -1): number {
  const format = formatter(timeZone);
  const local = localMinute(anchor, format);
  const period = cadence.kind === "hourly" ? hour : day;
  const first = Math.floor(local / period) * period;
  const clock = (cadence.kind === "hourly" ? 0 : cadence.hour * hour) + cadence.minute * minute;
  for (let i = 0; i < (cadence.kind === "hourly" ? 50 : 15); i++) {
    const candidate = first + i * direction * period + clock;
    if (!matchesDay(candidate, cadence)) continue;
    const approx = candidate - (local - Math.floor(anchor / minute) * minute);
    const offsets = [approx - 2 * day, approx, approx + 2 * day].map((sample) => localMinute(sample, format) - sample);
    const utc = utcAt(candidate, format, offsets);
    if (utc !== null && (direction === 1 ? utc > anchor : utc <= anchor)) return utc;
  }
  throw new RangeError("Unable to find an occurrence for this calendar");
}

export function nextOccurrence(cadence: ScheduleCadence, timeZone: string, after: number): number {
  return occurrence(cadence, timeZone, after, 1);
}

export function previousOccurrence(cadence: ScheduleCadence, timeZone: string, atOrBefore: number): number {
  return occurrence(cadence, timeZone, atOrBefore, -1);
}

export function upcomingOccurrences(
  cadence: ScheduleCadence,
  timeZone: string,
  after: number,
): [number, number, number] {
  const first = nextOccurrence(cadence, timeZone, after);
  const second = nextOccurrence(cadence, timeZone, first);
  return [first, second, nextOccurrence(cadence, timeZone, second)];
}
