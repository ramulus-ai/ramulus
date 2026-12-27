import type { Agent, Assignment, AssignmentStatus, ItemOf } from "@ramulus/core";

export type DisplayAssignmentStatus =
  AssignmentStatus | "awaiting_approval" | "awaiting_question" | "idle" | "interrupted";

export function resolveDelegationStatus(
  item: ItemOf<"delegation">,
  live: Assignment | undefined,
  targetAgent: Agent | undefined,
): { status: DisplayAssignmentStatus; needsAttention: boolean; isRunning: boolean } {
  const base: AssignmentStatus = live?.status ?? item.status;
  const isLocal = item.scope !== "cross-host";
  const blockerKind = live?.blockerDetail?.kind ?? null;
  const attention =
    targetAgent?.attention ?? (blockerKind === "approval" || blockerKind === "question" ? blockerKind : null);

  if (attention === "approval" && (base === "running" || base === "blocked" || base === "queued")) {
    return { status: "awaiting_approval", needsAttention: true, isRunning: false };
  }
  if (attention === "question" && (base === "running" || base === "blocked" || base === "queued")) {
    return { status: "awaiting_question", needsAttention: true, isRunning: false };
  }

  // Truthful cross-check against local child Agent state so a dead/finished child never falsely pulses "running".
  if (isLocal && base === "running" && targetAgent) {
    if (targetAgent.archived) {
      return { status: "cancelled", needsAttention: false, isRunning: false };
    }
    if (targetAgent.state === "idle" || targetAgent.state === "done") {
      return { status: "completed", needsAttention: false, isRunning: false };
    }
    if (targetAgent.state === "failed") {
      return { status: "failed", needsAttention: false, isRunning: false };
    }
    if (targetAgent.state === "interrupted") {
      return { status: "cancelled", needsAttention: false, isRunning: false };
    }
    if (targetAgent.state === "unknown") {
      return { status: "unknown", needsAttention: true, isRunning: false };
    }
    if (targetAgent.state === "waiting") {
      return { status: "blocked", needsAttention: true, isRunning: false };
    }
  }

  const needsAttention =
    base === "blocked" ||
    base === "pending_gate" ||
    base === "unknown" ||
    base === "partial" ||
    Boolean(targetAgent?.attention);

  return {
    status: base,
    needsAttention,
    isRunning: base === "running",
  };
}

export function effectiveSubagentStatus(
  item: ItemOf<"subagent">,
  live: { state: string } | undefined,
): ItemOf<"subagent">["status"] {
  if (!live) return item.status;
  if (live.state === "running" || live.state === "waiting" || live.state === "pending") return "running";
  if (live.state === "failed") return "failed";
  if (live.state === "interrupted") return "interrupted";
  if (live.state === "done" || live.state === "idle") {
    return item.status === "running" ? "completed" : item.status;
  }
  return item.status;
}
