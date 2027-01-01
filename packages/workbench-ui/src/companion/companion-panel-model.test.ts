import type { CompanionDelegation, CompanionMatter, CompanionTurn, CompanionWorkerSession } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  COMPANION_RECENT_TURN_DAYS,
  companionTurnTimestamp,
  companionWorkItems,
  recentCompanionTurns,
} from "./companion-panel-model.ts";

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);

function turn(turnId: string, at: number, overrides: Partial<CompanionTurn> = {}): CompanionTurn {
  return {
    turnId,
    companionId: "companion-1",
    priority: "P0",
    sourceKind: "chat",
    triggerId: null,
    triggerRunId: null,
    untrustedSource: false,
    grantCap: null,
    status: "completed",
    publicDelivery: "published",
    silenceReason: null,
    executor: "codex",
    model: null,
    nativeSessionId: null,
    sessionResetReason: null,
    runtimeRevision: null,
    memoryRevision: null,
    inputPreview: turnId,
    traceRelPath: null,
    toolCount: 0,
    error: null,
    queuedAt: at,
    startedAt: at,
    endedAt: at,
    ...overrides,
  };
}

describe("Companion panel view models", () => {
  it("mixes work by urgency and recency and keeps resolved matters available", () => {
    const self = { companionId: "source~me", hostId: "one", dataEpoch: "current" };
    const me = { ...self, companionId: "me" };
    const peer = { ...me, hostId: "two" };
    const matters = [
      { matterId: "open", status: "active", updatedAt: 2 },
      { matterId: "resolved", status: "resolved", updatedAt: 9 },
      { matterId: "blocked", status: "blocked", updatedAt: 1 },
      { matterId: "archived", status: "archived", updatedAt: 20 },
    ] as CompanionMatter[];
    const workers = [
      { workerId: "running", status: "running", updatedAt: 3 },
      { workerId: "idle", status: "idle", updatedAt: 7 },
      { workerId: "archived", status: "archived", updatedAt: 5 },
      { workerId: "stopped", status: "stopped", updatedAt: 8 },
    ] as CompanionWorkerSession[];
    const delegations = [
      { delegationId: "in", fromCompanion: peer, toCompanion: me, status: "needs_input", updatedAt: 4 },
      { delegationId: "out", fromCompanion: me, toCompanion: peer, status: "running", updatedAt: 6 },
      {
        delegationId: "other",
        fromCompanion: { ...me, dataEpoch: "old" },
        toCompanion: peer,
        status: "running",
        updatedAt: 10,
      },
      { delegationId: "self", fromCompanion: me, toCompanion: me, status: "completed", updatedAt: 8 },
    ] as CompanionDelegation[];
    const rows = companionWorkItems(self, matters, workers, delegations);
    expect(rows.map((row) => row.item)).toEqual([
      delegations[0],
      matters[2],
      delegations[1],
      workers[0],
      matters[0],
      matters[1],
      delegations[3],
      workers[1],
    ]);
  });

  it("uses the latest available turn timestamp and keeps a rolling seven-day window", () => {
    expect(companionTurnTimestamp(turn("queued", NOW, { startedAt: null, endedAt: null }))).toBe(NOW);
    expect(companionTurnTimestamp(turn("started", NOW, { endedAt: null }))).toBe(NOW);
    expect(companionTurnTimestamp(turn("ended", NOW, { endedAt: NOW + 1 }))).toBe(NOW + 1);

    const recent = turn("recent", NOW - 6 * 24 * 60 * 60 * 1000);
    const boundary = turn("boundary", NOW - COMPANION_RECENT_TURN_DAYS * 24 * 60 * 60 * 1000);
    const old = turn("old", NOW - 8 * 24 * 60 * 60 * 1000);

    expect(recentCompanionTurns([recent, boundary, old], NOW).map((item) => item.turnId)).toEqual([
      "recent",
      "boundary",
    ]);
  });
});
