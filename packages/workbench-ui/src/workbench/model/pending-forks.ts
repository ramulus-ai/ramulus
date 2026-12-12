// Ephemeral client-side tracker for in-flight conversation forks and freshly materialized
// forked Agents so the Sidebar, Conversation stage, and Thread rows render immediate,
// cohesive branching animations without polluting persisted UI state.
import type { ExecutorId } from "@ramulus/core";
import { create } from "zustand";

export interface PendingFork {
  id: string;
  sourceAgentId: string;
  sourceTitle: string;
  title: string;
  workspaceId: string;
  parentId: string | null;
  executor: ExecutorId;
  fromTurnId: string | null;
  fromTurnIndex: number | null;
  strategyHint: "native" | "context_carry";
  reason: "fork" | "edit_resend";
  startedAt: number;
}

interface PendingForkState {
  items: PendingFork[];
  /** Newly created forked Agent IDs highlighted briefly upon arrival in the sidebar. */
  recentForkIds: Record<string, number>;
  begin(fork: Omit<PendingFork, "id" | "startedAt">): string;
  end(id: string): void;
  markRecent(agentId: string): void;
  isForking(sourceAgentId: string, fromTurnId?: string | null): boolean;
  reset(): void;
}

const RECENT_FORK_TTL_MS = 1_100;
let seq = 0;
const recentTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const usePendingForks = create<PendingForkState>((set, get) => ({
  items: [],
  recentForkIds: {},
  begin(fork) {
    const id = `pf-${++seq}`;
    const entry: PendingFork = { ...fork, id, startedAt: Date.now() };
    set((s) => ({ items: [...s.items, entry] }));
    return id;
  },
  end(id) {
    set((s) => {
      const next = s.items.filter((item) => item.id !== id);
      return next.length === s.items.length ? s : { items: next };
    });
  },
  markRecent(agentId) {
    const prev = recentTimers.get(agentId);
    if (prev) clearTimeout(prev);
    set((s) => ({ recentForkIds: { ...s.recentForkIds, [agentId]: Date.now() } }));
    const timer = setTimeout(() => {
      recentTimers.delete(agentId);
      set((s) => {
        if (!(agentId in s.recentForkIds)) return s;
        const next = { ...s.recentForkIds };
        delete next[agentId];
        return { recentForkIds: next };
      });
    }, RECENT_FORK_TTL_MS);
    recentTimers.set(agentId, timer);
  },
  isForking(sourceAgentId, fromTurnId) {
    return get().items.some(
      (item) =>
        item.sourceAgentId === sourceAgentId && (fromTurnId === undefined || item.fromTurnId === (fromTurnId ?? null)),
    );
  },
  reset() {
    for (const timer of recentTimers.values()) clearTimeout(timer);
    recentTimers.clear();
    set({ items: [], recentForkIds: {} });
  },
}));
