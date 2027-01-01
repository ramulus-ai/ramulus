import {
  type EffortDelivery,
  type ExecutorInfo,
  type ModelOption,
  type RuntimeModel,
  splitFastEffortToken,
} from "@ramulus/core";
import type { T } from "../../i18n.tsx";
import { type Gate, reasoningEffort } from "./composer.ts";

export type GroupKey = "ready" | "setup" | "more";

export function formatExecutorVersion(version: string | null | undefined): string {
  const v = version?.trim();
  if (!v || v.toLowerCase() === "builtin") return "";
  return /^\d/.test(v) ? `v${v}` : v;
}

export function groupForExecutor(exec: ExecutorInfo, gate: Gate): GroupKey {
  if (gate.enabled) return "ready";
  const st = exec.readiness.status;
  if (st === "needs-login" || st === "probing" || st === "error") return "setup";
  return "more";
}

export function describeExecutor(t: T, exec: ExecutorInfo, gate: Gate, includeDetails = true): string {
  const ver = formatExecutorVersion(exec.readiness.version);
  const st = exec.readiness.status;
  if (st === "ready") {
    return [ver, exec.protocol].filter(Boolean).join(" · ");
  }
  if (st === "partial") {
    return [t("agents.store.partial"), ver, exec.protocol].filter(Boolean).join(" · ");
  }
  if (st === "needs-login") {
    return (includeDetails && exec.readiness.message?.trim()) || t("set.agents.needsLogin");
  }
  if (st === "not-installed") {
    return [exec.protocol, t("set.agents.notInstalled")].filter(Boolean).join(" · ");
  }
  if (st === "probing") {
    return t("agents.store.probing");
  }
  return (includeDetails && gate.detail?.trim()) || t(gate.reason ?? "composer.exec.error");
}

export function groupLabel(t: T, key: GroupKey): string {
  if (key === "ready") return t("composer.exec.groupReady");
  if (key === "setup") return t("composer.exec.groupSetup");
  return t("composer.exec.groupMore");
}

export function effortLabel(t: T, e: string): string {
  const label = reasoningEffort(e);
  const key = `effort.${label.trim().toLowerCase()}` as "effort.medium";
  const value = t(key);
  return value === key ? label : value;
}

/** A native turn observation can predate a live edit. Keep both, with distinct labels. */
export function effortSummary(t: T, selected: string | null, delivery?: EffortDelivery, observed?: RuntimeModel) {
  const level = (raw: string | null | undefined) => (raw ? splitFastEffortToken(raw).effort : null);
  const latest = delivery?.update ?? delivery;
  const requested = level(latest?.requested);
  const sent = level(latest?.sent);
  const native = level(observed?.effort);
  const reported = delivery?.update ? level(latest?.reported) : (native ?? level(latest?.reported));
  const saved = level(selected);
  const parts: string[] = [];
  if (saved && saved !== (requested ?? reported) && (latest || reported))
    parts.push(t("model.effortSelected", { level: effortLabel(t, saved) }));
  if (requested && requested !== "auto" && (requested !== sent || (reported && requested !== reported)))
    parts.push(t("model.effortRequested", { level: effortLabel(t, requested) }));
  if (sent && (delivery?.update || sent !== reported))
    parts.push(t(delivery?.update ? "model.effortSteps" : "model.effortSent", { level: effortLabel(t, sent) }));
  if (!sent && !reported && requested && requested !== "auto") parts.push(t("model.effortUnset"));
  if (reported && (!delivery?.update || sent !== reported))
    parts.push(t("model.effortReported", { level: effortLabel(t, reported) }));
  return { text: parts.join(" · "), level: reported ?? sent, difference: parts.length > 1 };
}

const GENERIC_DEFAULT_RE = /^default(?:\s*\(.*\))?$/i;

export function modelDisplayName(m: ModelOption | undefined, fallbackId: string | null, noneLabel: string): string {
  if (!m) return fallbackId ?? noneLabel;
  if (m.resolvedModel && GENERIC_DEFAULT_RE.test(m.label.trim())) return m.resolvedModel;
  return m.label || m.resolvedModel || m.id;
}

export function modelSubId(m: ModelOption, displayName: string): string {
  if (m.resolvedModel && m.resolvedModel !== m.id) return `${m.id} · ${m.resolvedModel}`;
  return m.id !== displayName ? m.id : "";
}
