import type { CommandOf, Schedule, Turn, WorkRun, WorkRunStatus } from "@ramulus/core";
import type { UnitOfWork } from "../ports.ts";

export type DispatchCommand = CommandOf<"agent.create" | "agent.send" | "agent.goal" | "agent.followUp.continue">;

export interface DispatchWork {
  command: DispatchCommand;
  workspaceId: string;
  executor: string;
  agentId: string | null;
}

export interface ScheduleRecord {
  schedule: Schedule;
  executionGrantId: string | null;
  processedThroughAt: number | null;
}

export interface RunRecord {
  run: WorkRun;
  inheritedSchedule?: Pick<WorkRun, "scheduleId" | "scheduleRevision">;
  work: DispatchWork | null;
  authorityId: string | null;
  executionGrantId: string | null;
  expiresAt: number | null;
}

export const ACTIVE_RUN_STATES = ["starting", "running", "stopping"] as const satisfies readonly WorkRunStatus[];

export interface SchedulingStore extends UnitOfWork {
  afterCommit(effect: () => void): void;
  schedules(): Schedule[];
  nextScheduleAt(): number | null;
  schedule(id: string): ScheduleRecord | null;
  dueScheduleIds(now: number): string[];
  saveSchedule(record: ScheduleRecord): void;
  run(id: string): RunRecord | null;
  runForTurn(turnId: string): RunRecord | null;
  liveRuns(): RunRecord[];
  liveRunsForSchedule(scheduleId: string): RunRecord[];
  liveRunsForAgent(agentId: string): RunRecord[];
  hasRunConflict(agentId: string | null, scheduleId: string | null, admission: "new" | "queued"): boolean;
  queuedRunIds(): string[];
  recentRuns(): WorkRun[];
  saveRun(record: RunRecord): void;
  setFollowUpAuthority(itemId: string, authorityId: string | null): void;
  followUpAuthority(itemId: string): string | null;
  deleteFollowUpAuthority(itemId: string): void;
}

export interface TurnScheduling {
  canRetryAccount(turnId: string): boolean;
  retryAccount(turnId: string, nextTurnId: string): void;
  dispatching(turnId: string): void;
  /** Read-only re-check of execution grant validity right before wire delivery (avoids a duplicate write lock). */
  verifyDispatchAllowed?(turnId: string): void;
  started(turnId: string): void;
  finish(turn: Turn): void;
  recoveryStatus(turn: Turn): Turn["status"];
  continueAfterTurn(agentId: string, itemId: string, workspaceId: string, executor: string): void;
  canContinueFollowUp?(itemId: string, workspaceId: string): boolean;
  forgetFollowUp?(itemId: string): void;
  reconcileUnknownTurn?(turnId: string, status: "completed" | "interrupted", reason: string): string | null;
}
