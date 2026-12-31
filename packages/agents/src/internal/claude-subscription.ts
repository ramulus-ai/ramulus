import {
  type AgentEvent,
  type ClaudeSubscriptionEvidence,
  ClaudeSubscriptionWindow,
  type RateLimitNotice,
} from "@ramulus/core";
import { type JsonObject, num, obj, str } from "./json.ts";

function field(info: JsonObject, camel: string, snake: string) {
  if (!(camel in info)) return info[snake];
  return snake in info && info[camel] !== info[snake] ? undefined : info[camel];
}

/** Relative retry hints and the capped error backoff cannot prove a weekly window. */
export function claudeWeeklyReset(info: JsonObject, now: number): number | null {
  const raw = num(field(info, "resetsAt", "resets_at"));
  if (raw === null) return null;
  const reset = raw < 1e11 ? raw * 1000 : raw;
  return Number.isSafeInteger(reset) && reset > now && reset <= now + 7 * 86_400_000 ? reset : null;
}

/** Accept just one main-session response with one model and one native measurement. */
export class ClaudeSubscriptionObservation {
  #invalid = false;
  #model = "";
  #anchor = "";
  #session = "";
  #reading: (ClaudeSubscriptionEvidence & { usedPercent: number }) | null = null;

  observe(frame: JsonObject, session: string, now: number): ClaudeSubscriptionEvidence | undefined {
    if (this.#invalid) return;
    if (
      frame.parent_tool_use_id != null ||
      (frame.type === "system" && ["model_fallback", "api_retry", "compact_boundary"].includes(str(frame.subtype))) ||
      (frame.session_id !== undefined && frame.session_id !== session)
    ) {
      this.#invalid = true;
      return;
    }
    if (frame.type === "system" && frame.subtype === "init") {
      if (this.#session || frame.apiKeySource !== "none" || !str(frame.model) || frame.session_id !== session)
        this.#invalid = true;
      this.#session = session;
      this.#model = str(frame.model);
      return;
    }
    if (frame.type !== "rate_limit_event" && frame.type !== "assistant") return;
    if (!this.#session || frame.session_id !== this.#session) {
      this.#invalid = true;
      return;
    }
    if (frame.type === "assistant") {
      if (this.#anchor || obj(frame.message).model !== this.#model || !str(frame.uuid) || frame.error)
        this.#invalid = true;
      this.#anchor = str(frame.uuid);
      return;
    }
    const info = obj(frame.rate_limit_info);
    const window = ClaudeSubscriptionWindow.safeParse(field(info, "rateLimitType", "rate_limit_type"));
    const resetsAt = claudeWeeklyReset(info, now);
    if (
      this.#reading ||
      !window.success ||
      resetsAt === null ||
      field(info, "isUsingOverage", "is_using_overage") !== false
    ) {
      this.#invalid = true;
      return;
    }
    const evidence: ClaudeSubscriptionEvidence = {
      model: this.#model,
      window: window.data,
      observedAt: now,
      resetsAt,
      isUsingOverage: false,
    };
    if (info.status === "rejected") {
      this.#invalid = true;
      return evidence;
    }
    const fraction = num(info.utilization);
    if (info.status !== "allowed" || fraction === null || fraction < 0 || fraction >= 1) {
      this.#invalid = true;
      return;
    }
    this.#reading = { ...evidence, usedPercent: fraction * 100 };
  }

  completed(
    result: JsonObject,
    now: number,
  ): (Extract<AgentEvent, { type: "status.notice" }> & RateLimitNotice) | null {
    const reading = this.#reading;
    const usage = obj(result.modelUsage);
    const output = num(obj(usage[this.#model]).outputTokens);
    if (
      this.#invalid ||
      !reading ||
      !this.#anchor ||
      reading.resetsAt <= now ||
      result.session_id !== this.#session ||
      result.subtype !== "success" ||
      result.is_error !== false ||
      result.stop_reason !== "end_turn" ||
      (result.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length)) ||
      (result.permission_denials !== undefined &&
        (!Array.isArray(result.permission_denials) || result.permission_denials.length)) ||
      Object.keys(usage).length !== 1 ||
      output === null ||
      !Number.isSafeInteger(output) ||
      output <= 0
    )
      return null;
    const { usedPercent, ...evidence } = reading;
    return {
      type: "status.notice",
      code: "rate_limited",
      level: "info",
      message: "",
      rateLimitStatus: "allowed",
      rateLimitType: evidence.window,
      usedPercent,
      claudeSubscription: { ...evidence, nativeTurnId: this.#anchor },
    };
  }
}
