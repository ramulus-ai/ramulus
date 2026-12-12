// Local state for the dedicated `Computer` destination:
// - Act 1 (Device Deck) <-> Act 2 (Immersive Cinema Stage) route
// - Bounded MRU session pool keeps the last painted frame and local controls ready for tab switching.
// - Per-Host status & target cache so Device Deck and Sidebar render immediately without flicker.
import type { ComputerStatus } from "@ramulus/client";
import type { ComputerTarget } from "@ramulus/core";
import { create } from "zustand";
import { clearSessionThumbnail } from "../../computer/host-helpers.ts";

type ComputerDestRoute = { view: "deck" } | { view: "session"; sessionId: string };

export interface HostComputerSnapshot {
  status: ComputerStatus | null;
  targets: ComputerTarget[];
  loading: boolean;
  error: string | null;
  updatedAt: number;
}

const MAX_WARM_SESSIONS = 3;

export interface ComputerDestState {
  route: ComputerDestRoute;
  /** Most recently viewed sessions kept warm in standby (first entry is most recent). */
  warmSessionIds: string[];
  /** Session IDs that have been confirmed present in Host projections (survives destination switches). */
  knownSessionIds: string[];
  /** Host key currently opening a desktop/target session (shared across Sidebar & Deck to prevent duplicates). */
  openingHostKey: string | null;
  /** Per-Host computer readiness & display/window target cache keyed by HostSourceSummary.key. */
  hostSnapshots: Record<string, HostComputerSnapshot>;
  openSession(sessionId: string): void;
  showDeck(): void;
  evictSession(sessionId: string): void;
  replaceSession(fromId: string, toId: string): void;
  markSessionsKnown(ids: readonly string[]): void;
  setOpeningHostKey(hostKey: string | null): void;
  setHostSnapshot(hostKey: string, patch: Partial<HostComputerSnapshot>): void;
  pruneHostSnapshots(validKeys: ReadonlySet<string>): void;
}

const EMPTY_SNAPSHOT: HostComputerSnapshot = {
  status: null,
  targets: [],
  loading: false,
  error: null,
  updatedAt: 0,
};

export const useComputerDestStore = create<ComputerDestState>((set) => ({
  route: { view: "deck" },
  warmSessionIds: [],
  knownSessionIds: [],
  openingHostKey: null,
  hostSnapshots: {},

  openSession(sessionId) {
    set((s) => {
      const nextWarm = [sessionId, ...s.warmSessionIds.filter((id) => id !== sessionId)].slice(0, MAX_WARM_SESSIONS);
      return {
        route: { view: "session", sessionId },
        warmSessionIds: nextWarm,
      };
    });
  },

  showDeck() {
    set({ route: { view: "deck" } });
  },

  evictSession(sessionId) {
    clearSessionThumbnail(sessionId);
    set((s) => {
      const nextWarm = s.warmSessionIds.filter((id) => id !== sessionId);
      const nextKnown = s.knownSessionIds.filter((id) => id !== sessionId);
      const isViewing = s.route.view === "session" && s.route.sessionId === sessionId;
      return {
        warmSessionIds: nextWarm,
        knownSessionIds: nextKnown,
        route: isViewing ? { view: "deck" } : s.route,
      };
    });
  },

  replaceSession(fromId, toId) {
    clearSessionThumbnail(fromId);
    set((s) => {
      const isViewingFrom = s.route.view === "session" && s.route.sessionId === fromId;
      const nextWarm = isViewingFrom
        ? [toId, ...s.warmSessionIds.filter((id) => id !== fromId && id !== toId)].slice(0, MAX_WARM_SESSIONS)
        : s.warmSessionIds.map((id) => (id === fromId ? toId : id)).slice(0, MAX_WARM_SESSIONS);
      return {
        warmSessionIds: nextWarm,
        knownSessionIds: s.knownSessionIds.filter((id) => id !== fromId),
        route: isViewingFrom ? { view: "session", sessionId: toId } : s.route,
      };
    });
  },

  markSessionsKnown(ids) {
    set((s) => {
      const warmSet = new Set(s.warmSessionIds);
      const next = new Set(s.knownSessionIds.filter((id) => warmSet.has(id)));
      let changed = next.size !== s.knownSessionIds.length;
      for (const id of ids) {
        if (warmSet.has(id) && !next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? { knownSessionIds: [...next] } : s;
    });
  },

  setOpeningHostKey(hostKey) {
    set({ openingHostKey: hostKey });
  },

  setHostSnapshot(hostKey, patch) {
    set((s) => ({
      hostSnapshots: {
        ...s.hostSnapshots,
        [hostKey]: {
          ...(s.hostSnapshots[hostKey] ?? EMPTY_SNAPSHOT),
          ...patch,
        },
      },
    }));
  },

  pruneHostSnapshots(validKeys) {
    set((s) => {
      const keys = Object.keys(s.hostSnapshots);
      if (keys.every((k) => validKeys.has(k))) return s;
      const next: Record<string, HostComputerSnapshot> = {};
      for (const k of keys) {
        if (validKeys.has(k) && s.hostSnapshots[k]) next[k] = s.hostSnapshots[k];
      }
      return { hostSnapshots: next };
    });
  },
}));
