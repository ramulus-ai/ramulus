import { ScheduleCadence } from "@ramulus/core";
import { flagInt, flagStr } from "../framework/args.ts";
import { CliError, EXIT_USAGE } from "../framework/envelope.ts";
import type { FlagDoc } from "../framework/registry.ts";
import { cliText } from "../i18n.ts";

export const cadenceFlags: FlagDoc[] = [
  {
    name: "cadence",
    type: "string",
    description: cliText(
      "Schedule cadence: hourly | daily (default) | weekdays | weekly",
      "重复周期，支持 hourly、daily（默认）、weekdays 和 weekly",
    ),
  },
  { name: "hour", type: "integer", description: cliText("Hour of day (0-23, default 9)", "小时（0–23，默认 9）") },
  { name: "minute", type: "integer", description: cliText("Minute of hour (0-59, default 0)", "分钟（0–59，默认 0）") },
  {
    name: "weekday",
    type: "integer",
    description: cliText(
      "Weekday for weekly cadence (0=Sun..6=Sat, default 1)",
      "每周几（0 为周日，6 为周六，默认 1）",
    ),
  },
  {
    name: "timezone",
    type: "string",
    description: cliText("IANA time zone (defaults to local system time zone)", "IANA 时区（默认使用本机时区）"),
  },
];
export const missedFlag: FlagDoc = {
  name: "missed",
  aliases: ["missed-policy"],
  type: "string",
  description: cliText(
    "Missed occurrence policy: skip (default) | catchup",
    "错过时选择 skip（默认跳过）或 catchup（补跑）",
  ),
};

export const buildScheduleCadence = (parsed: Parameters<typeof flagStr>[0]) => {
  const kind = flagStr(parsed, "cadence") ?? "daily";
  const minute = flagInt(parsed, "minute") ?? 0;
  const hour = flagInt(parsed, "hour") ?? 9;
  const weekday = flagInt(parsed, "weekday") ?? 1;
  const raw =
    kind === "hourly"
      ? { kind: "hourly" as const, minute }
      : kind === "weekdays"
        ? { kind: "weekdays" as const, hour, minute }
        : kind === "weekly"
          ? { kind: "weekly" as const, weekday, hour, minute }
          : { kind: kind as "daily", hour, minute };
  const checked = ScheduleCadence.safeParse(raw);
  if (!checked.success) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_cadence",
      message: checked.error.issues.map((i) => `${i.path.join(".") || "cadence"}: ${i.message}`).join("; "),
    });
  }
  return checked.data;
};
