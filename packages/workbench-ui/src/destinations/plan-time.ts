import type { Schedule } from "@ramulus/core";
import { isCjkLocale, resolveLocalePreference } from "@ramulus/i18n/runtime";
import type { T } from "../i18n.tsx";

export function scheduleKey(id: string) {
  return `schedule:${id}`;
}

export function weekName(day: number, locale: string) {
  const cjk = isCjkLocale(resolveLocalePreference(locale));
  return new Intl.DateTimeFormat(locale, { weekday: cjk ? "narrow" : "long", timeZone: "UTC" }).format(
    Date.UTC(2026, 10, 29 + day),
  );
}

export function scheduleTime(instant: number, timeZone: string, locale: string) {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(instant);
}

const pad = (time: number) => String(time).padStart(2, "0");

export function cadenceText(schedule: Pick<Schedule, "cadence">, t: T, locale: string) {
  const { cadence } = schedule;
  if (cadence.kind === "hourly") return t("plans.cadence.hourlyTime", { minute: pad(cadence.minute) });
  const time = `${pad(cadence.hour)}:${pad(cadence.minute)}`;
  return cadence.kind === "weekly"
    ? t("plans.cadence.weeklyTime", { time, day: weekName(cadence.weekday, locale) })
    : t(`plans.cadence.${cadence.kind}Time`, { time });
}
