import {
  type CompanionInstanceConfig,
  type CompanionNotificationRule,
  type CompanionTriggerRule,
  type HostCompanionDefaults,
  type Schedule,
  scheduleLocalTimestamp,
  unscopeIdentifier,
} from "@ramulus/core";

type QuietSettings = Pick<CompanionInstanceConfig, "quiet" | "quietHoursOverride">;
type QuietDefaults = Pick<HostCompanionDefaults, "quietHours">;
const minute = 60_000;
const day = 1440;

function clockMinutes(clock: string): number {
  const [hours, minutes] = clock.split(":").map(Number);
  return Math.min(23, hours || 0) * 60 + Math.min(59, minutes || 0);
}

function localClock(at: number, zone: string) {
  return scheduleLocalTimestamp(at, zone).scheduledLocalTime.slice(11);
}

/** A manual pause wins even over a per-Companion opt-out. Equal endpoints disable the window. */
export function companionQuietHours(defaults: QuietDefaults, companion: QuietSettings) {
  if (companion.quiet || companion.quietHoursOverride === "on") return "manual";
  const hours = defaults.quietHours;
  if (companion.quietHoursOverride === "off" || !hours.enabled) return null;
  const start = clockMinutes(hours.start);
  const end = clockMinutes(hours.end);
  if (start === end) return null;
  let timeZone = hours.timeZone;
  try {
    // Older Hosts accept arbitrary zone strings and evaluate invalid ones in UTC.
    localClock(0, timeZone);
  } catch {
    timeZone = "UTC";
  }
  return { start, end, timeZone };
}

type QuietWindow = Exclude<ReturnType<typeof companionQuietHours>, string | null>;

function isQuiet(window: QuietWindow, minutes: number) {
  const { start, end } = window;
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

export function companionQuietMode(
  defaults: QuietDefaults,
  companion: QuietSettings,
  at = Date.now(),
): "manual" | "scheduled" | null {
  const hours = companionQuietHours(defaults, companion);
  if (!hours || hours === "manual") return hours;
  return isQuiet(hours, clockMinutes(localClock(at, hours.timeZone))) ? "scheduled" : null;
}

/** Show the current (or next) quiet window at the reminder's occurrence, in the reader's zone. */
export function companionQuietPreview(
  defaults: QuietDefaults,
  companion: QuietSettings,
  at: number,
  localZone: string,
) {
  const hours = companionQuietHours(defaults, companion);
  if (!hours || hours === "manual") return hours;
  const { start, end, timeZone } = hours;
  const anchor = Math.floor(at / minute) * minute;
  const current = clockMinutes(localClock(anchor, timeZone));
  const conflict = isQuiet(hours, current);
  const sinceStart = (current - start + day) % day;
  const from = anchor + (conflict ? -sinceStart : day - sinceStart) * minute;
  const to = from + ((end - start + day) % day) * minute;
  // On an offset transition the boundary may be repeated or skipped. Check actual minutes
  // just like the Host's digest timer, including a spring-forward jump past the end.
  const quietAt = (instant: number) => isQuiet(hours, clockMinutes(localClock(instant, timeZone)));
  function boundary(estimate: number, entering: boolean) {
    if (quietAt(estimate) === entering && quietAt(estimate - minute) !== entering) return estimate;
    const direction = entering && conflict ? -1 : 1;
    for (let i = 0; i <= day * 2; i++) {
      const cursor = anchor + i * direction * minute;
      if (quietAt(cursor) === entering && quietAt(cursor - minute) !== entering) return cursor;
    }
    return null;
  }
  const startAt = boundary(from, true);
  const endAt = boundary(to, false);
  return {
    timeZone,
    conflict,
    localZone,
    time: localClock(at, localZone),
    start: startAt === null ? null : localClock(startAt, localZone),
    end: endAt === null ? null : localClock(endAt, localZone),
  };
}

/** Keep a webhook URL, verification flag and credential together when following a Host rule. */
export function companionNotificationPolicy(companionId: string, rules: readonly CompanionNotificationRule[]) {
  const own = rules.find((rule) => rule.companionId === companionId);
  const global = rules.find((rule) => rule.companionId === null);
  const inherits = !own || own.mode === "inherit";
  let effective = own;
  if (inherits && global && (global.mode !== "inherit" || !own?.outboundWebhookUrl)) {
    effective = global;
  }
  return { own, inherits, effective, muted: effective?.mode === "silent_inbox" };
}

/** HostDirectory scopes Plan IDs but leaves the trigger's nested source IDs Host-local. */
export function linkedCompanionPlan(rule: CompanionTriggerRule, plan: Schedule | null | undefined): plan is Schedule {
  return Boolean(
    rule.source.type === "schedule" &&
      rule.source.scheduleId &&
      plan &&
      plan.deletedAt === null &&
      plan.target.kind === "companion_trigger" &&
      plan.target.companionId === rule.companionId &&
      unscopeIdentifier(plan.target.triggerId) === rule.triggerId &&
      unscopeIdentifier(plan.id) === rule.source.scheduleId,
  );
}

export function companionPlanState(rule: CompanionTriggerRule, plan: Schedule | null | undefined) {
  if (rule.source.type !== "schedule") return null;
  if (!rule.enabled && !rule.source.scheduleId) return "disabled";
  if (!linkedCompanionPlan(rule, plan)) return "unavailable";
  if (!plan.executionAuthorized) return "revoked";
  if (!plan.enabled) return "paused";
  if (!rule.enabled) return "disabled";
  return plan.nextAt === null ? "unscheduled" : "ready";
}
