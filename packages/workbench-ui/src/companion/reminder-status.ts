import { COMPANION_EVENT_PRESETS, companionPlanState, linkedCompanionPlan } from "@ramulus/companion";
import type {
  CompanionStatus,
  CompanionTriggerRule,
  CompanionTriggerRun,
  CompanionTriggerSource,
  CompanionTurn,
  Schedule,
} from "@ramulus/core";
import { formatList, type Locale } from "@ramulus/i18n/runtime";
import { cadenceText, scheduleTime } from "../destinations/plan-time.ts";
import type { T } from "../i18n.tsx";

export function reminderEventLabel(event: string, t: T) {
  const preset = COMPANION_EVENT_PRESETS.find((name) => name === event);
  return preset ? t(`companion.trigger.event.${preset}`) : event;
}

export function reminderSourceLabel(source: CompanionTriggerSource, t: T, locale: Locale): string {
  switch (source.type) {
    case "schedule":
      return `${cadenceText(source, t, locale)} · ${source.timeZone}`;
    case "filesystem":
      return `${source.basePath} (${source.globs.join(", ")})`;
    case "ramulus_event":
      return formatList(
        source.eventTypes.map((event) => reminderEventLabel(event, t)),
        locale,
        { type: "disjunction" },
      );
    case "mcp":
      return `${source.serverName} · ${source.eventKind}`;
    case "webhook":
      return [
        t(source.authKind === "hmac_sha256" ? "companion.trigger.webhook.hmac" : "companion.trigger.webhook.bearer"),
        t(
          source.offlinePolicy === "reject_503"
            ? "companion.trigger.webhook.reject503"
            : "companion.trigger.webhook.relayBuffer",
        ),
      ].join(" · ");
  }
}

export function reminderState(
  rule: CompanionTriggerRule,
  schedules: readonly Schedule[],
  status: CompanionStatus,
  t: T,
  locale: Locale,
) {
  const plan =
    rule.source.type === "schedule" ? schedules.find((candidate) => linkedCompanionPlan(rule, candidate)) : undefined;
  const state = companionPlanState(rule, plan);
  const blocked = state === "revoked" || state === "paused" || state === "unavailable" || state === "unscheduled";
  const label =
    status !== "active"
      ? t("companion.trigger.inactive")
      : state === "paused"
        ? t("companion.trigger.planPaused")
        : state === "revoked"
          ? t("plans.state.revoked")
          : state === "unavailable"
            ? t("companion.trigger.planUnavailable")
            : state === "unscheduled"
              ? t("plans.state.unscheduled")
              : t(`companion.trigger.health.${state ?? rule.health}`);
  const next =
    status === "active" && state === "ready" && plan?.nextAt != null
      ? t("plans.nextAt", { time: scheduleTime(plan.nextAt, plan.timeZone, locale) })
      : null;
  const source =
    plan && rule.source.type === "schedule"
      ? { ...rule.source, cadence: plan.cadence, timeZone: plan.timeZone, missedPolicy: plan.missedPolicy }
      : rule.source;
  return { plan, label, next, blocked, source };
}

export function reminderRunLabel(run: CompanionTriggerRun, turn: CompanionTurn | undefined, t: T) {
  if (
    run.quietAction === "silence" ||
    (run.outcome === "quiet_deferred" && run.reason?.endsWith("quietHours (silence)"))
  ) {
    return t("companion.trigger.outcome.silenced");
  }
  if (run.outcome !== "accepted") return t(`companion.trigger.outcome.${run.outcome}`);
  if (!run.turnId) return t("plans.status.unknown");
  if (!turn || turn.turnId !== run.turnId || turn.companionId !== run.companionId) {
    return t("companion.trigger.outcome.accepted");
  }
  const published = turn.publicDelivery === "published" || turn.publicDelivery === "fallback_published";
  if (turn.status === "failed" || turn.status === "cancelled" || turn.status === "unknown") {
    const status = turn.status === "unknown" ? t("plans.status.unknown") : t(`companion.turn.status.${turn.status}`);
    return published ? `${t("companion.trigger.inChat")} · ${status}` : status;
  }
  if (published) return t("companion.trigger.inChat");
  if (turn.publicDelivery === "silenced") return t("companion.trigger.outcome.silenced");
  if (turn.status === "completed") return t("companion.delivery.missing");
  return t("companion.trigger.outcome.accepted");
}
