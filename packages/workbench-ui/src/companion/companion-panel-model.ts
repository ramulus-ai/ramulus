import type {
  CompanionDelegation,
  CompanionMatter,
  CompanionRef,
  CompanionTurn,
  CompanionWorkerSession,
} from "@ramulus/core";
import { sameCompanionRef } from "./companion-ref.ts";

export const COMPANION_RECENT_TURN_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

type WorkItem =
  | { kind: "matter"; item: CompanionMatter }
  | { kind: "worker"; item: CompanionWorkerSession }
  | { kind: "delegation"; item: CompanionDelegation };

function workPriority({ item }: WorkItem): number {
  switch (item.status) {
    case "blocked":
    case "needs_input":
    case "failed":
    case "unknown":
      return 0;
    case "resolved":
    case "idle":
    case "completed":
    case "cancelled":
      return 2;
    default:
      return 1;
  }
}

/** Keep one order across the three SDK snapshots, including resolved matters. */
export function companionWorkItems(
  owner: CompanionRef,
  matters: readonly CompanionMatter[],
  workers: readonly CompanionWorkerSession[],
  delegations: readonly CompanionDelegation[],
): WorkItem[] {
  const rows: WorkItem[] = [];
  for (const item of matters) {
    if (item.status !== "archived") rows.push({ kind: "matter", item });
  }
  for (const item of workers) {
    if (item.status !== "stopped" && item.status !== "archived") rows.push({ kind: "worker", item });
  }
  for (const item of delegations) {
    if (sameCompanionRef(owner, item.fromCompanion) || sameCompanionRef(owner, item.toCompanion)) {
      rows.push({ kind: "delegation", item });
    }
  }
  return rows.sort((a, b) => workPriority(a) - workPriority(b) || b.item.updatedAt - a.item.updatedAt);
}

export function companionTurnTimestamp(turn: Pick<CompanionTurn, "queuedAt" | "startedAt" | "endedAt">): number {
  return turn.endedAt ?? turn.startedAt ?? turn.queuedAt;
}

/** Keeps the rolling recent window used by both the overview card and its drill-in history page. */
export function recentCompanionTurns(
  turns: readonly CompanionTurn[],
  now = Date.now(),
  days = COMPANION_RECENT_TURN_DAYS,
): CompanionTurn[] {
  const cutoff = now - days * DAY_MS;
  return turns.filter((turn) => companionTurnTimestamp(turn) >= cutoff);
}
