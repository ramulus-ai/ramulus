import type { ScheduleCadence } from "@ramulus/core";
import { isCjkLocale, resolveLocalePreference } from "@ramulus/i18n/runtime";
import type { T } from "../i18n.tsx";

const compactDateFmtCache = new Map<string, Intl.DateTimeFormat>();
export function formatCompactPlanDate(locale: string, timeZone: string | undefined, ts: number): string {
  const key = `${locale}|${timeZone ?? ""}`;
  let fmt = compactDateFmtCache.get(key);
  if (!fmt) {
    if (compactDateFmtCache.size > 32) compactDateFmtCache.clear();
    fmt = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      ...(timeZone ? { timeZone } : {}),
    });
    compactDateFmtCache.set(key, fmt);
  }
  return fmt.format(ts);
}

export function weekName(day: number, locale: string) {
  const cjk = isCjkLocale(resolveLocalePreference(locale));
  return new Intl.DateTimeFormat(locale, { weekday: cjk ? "narrow" : "long", timeZone: "UTC" }).format(
    Date.UTC(2026, 10, 29 + day),
  );
}

const pad = (time: number) => String(time).padStart(2, "0");

export function cadenceText({ cadence }: { cadence: ScheduleCadence }, t: T, locale: string) {
  if (cadence.kind === "hourly") return t("plans.cadence.hourlyTime", { minute: pad(cadence.minute) });
  const time = `${pad(cadence.hour)}:${pad(cadence.minute)}`;
  return cadence.kind === "weekly"
    ? t("plans.cadence.weeklyTime", { time, day: weekName(cadence.weekday, locale) })
    : t(`plans.cadence.${cadence.kind}Time`, { time });
}
