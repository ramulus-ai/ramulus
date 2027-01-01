import type { CompanionDelegation, CompanionMatter, CompanionWorkerSession } from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { useMemo } from "react";
import { useCompanionSlice } from "./companion-ref.ts";
import { workerDisplayStatus } from "./display-status.ts";

/** "active" means the matter is open. Execution belongs to its linked work. */
export function useMatterStatus(
  companionId: string | null,
  workers: readonly CompanionWorkerSession[],
  delegations: readonly CompanionDelegation[],
) {
  const messages = useCompanionSlice(companionId, (s) =>
    companionId ? s.companionConversations?.[companionId]?.messages : undefined,
  );
  return useMemo(() => {
    const work = new Map<string, { key: MessageKey; priority: number; updatedAt: number }>();
    const record = (id: string | null, key: MessageKey, priority: number, updatedAt: number) => {
      if (!id) return;
      const prior = work.get(id);
      if (!prior || prior.priority < priority || (prior.priority === priority && prior.updatedAt < updatedAt)) {
        work.set(id, { key, priority, updatedAt });
      }
    };
    for (const m of messages ?? []) record(m.matterId, "companion.matter.status.active", 0, m.createdAt);
    for (const w of workers) {
      if (w.status === "archived") continue;
      const priority = w.status === "running" ? 3 : w.status === "queued" ? 2 : 1;
      record(w.matterId, `companion.worker.status.${workerDisplayStatus(w)}`, priority, w.updatedAt);
    }
    for (const d of delegations) {
      const priority =
        d.status === "needs_input"
          ? 4
          : d.status === "running"
            ? 3
            : d.status === "accepted" || d.status === "pending_delivery"
              ? 2
              : 1;
      record(d.matterId, `companion.delegate.status.${d.status}`, priority, d.updatedAt);
    }
    return (matter: CompanionMatter): MessageKey => {
      if (matter.status !== "active") return `companion.matter.status.${matter.status}`;
      const linked = work.get(matter.matterId);
      if (linked) return linked.key;
      return matter.coordinationId ||
        matter.linkedWorkerIds.length ||
        matter.linkedDelegationIds.length ||
        matter.linkedAgentRefs.length
        ? "companion.matter.status.active"
        : "companion.matter.status.notStarted";
    };
  }, [messages, workers, delegations]);
}
