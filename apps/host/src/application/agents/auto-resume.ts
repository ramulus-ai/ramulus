// Host-authoritative Automatic Disconnect & Restart Resume Coordinator.
//
// Owns both recovery triggers:
// 1. Host startup after graceful restart, upgrade, or unexpected crash (`onHostStarted`).
// 2. Live runtime disconnect (`transport_lost`), system sleep/wake (`power_resume` / clock-drift),
//    and executor readiness recovery (`onTurnFinished`, `onPowerResume`, `onExecutorsUpdated`).
//
// Recovery pipeline preserves Ramulus's honest recovery guarantees:
// - Never resumes explicit user stops (`user_stop`) or archive stops (`archive`).
// - Never bypasses human permission approvals or questions (`interruptedWaitingForHuman`).
// - Always runs non-destructive `reconcileUnknown(mode: "check")` first on `unknown` turns so
//   already-completed native replies are backfilled without sending a redundant resume turn.
// - Enforces freshness TTL, deterministic idempotent commandIds, persisted crash-loop circuit
//   breaking, per-Agent overrides, DAG bottom-up child-before-parent ordering, and staggered
//   concurrency (`maxConcurrent`).
import {
  type Agent,
  type AttachmentRef,
  type AutoResumeSettings,
  type AutoResumeState,
  type AutoResumeTier,
  type AutoResumeTrigger,
  autoResumeCommandId,
  buildAutoResumePrompt,
  effectiveAgentAutoResumeMode,
  inferTurnInterruptionKind,
  isAutoResumableInterruption,
  isNativeSubagent,
  type Mention,
  pendingFollowUps,
  type Turn,
  type WorkRun,
} from "@ramulus/core";
import type { Repo } from "../../storage/repo.ts";
import type { NotificationService } from "../notifications.ts";
import type { Scheduler } from "../scheduling/scheduler.ts";
import type { Executors } from "./executors.ts";
import { hasComputerLiveInput } from "./interrupted-carry.ts";
import type { AgentRuntime } from "./runtime.ts";

export interface AutoResumeOverrides extends Partial<AutoResumeSettings> {
  /** Convenience test/env toggle; `false` forces effective mode to `"off"`. */
  enabled?: boolean;
  /** Backoff schedule (ms) used for live `transport_lost` disconnect retries. */
  liveBackoffMs?: readonly number[];
  /** Stagger interval (ms) between concurrent startup launches. */
  staggerMs?: number;
  /** Interval (ms) for wall-clock drift sleep/wake detection (`0` disables timer). */
  clockDriftCheckMs?: number;
  /** Threshold (ms) of unexpected wall-clock jump treated as system sleep/wake. */
  clockDriftThresholdMs?: number;
}

export interface AutoResumeCoordinatorDeps {
  repo: Repo;
  runtime: AgentRuntime;
  scheduler: Scheduler;
  executors: Executors;
  notifications: Pick<NotificationService, "record">;
  hostId: string;
  now?: () => number;
  overrides?: AutoResumeOverrides;
}

/** Only valid within one synchronous startup/wake scan. Dispatch always rechecks live state. */
interface ResumeCandidate {
  agent: Agent;
  settings: AutoResumeSettings;
  latestTurn: Turn | null;
  heldRun: WorkRun | null;
}

interface ScheduledEntry {
  agentId: string;
  rootTurnId: string;
  trigger: AutoResumeTrigger;
  tier: AutoResumeTier;
  toolNames: string[];
  attempt: number;
  maxAttempts: number;
  backoffIndex: number;
  runAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Present only while native history is being checked, before admission. */
  reconcilingChildren?: Set<string>;
}

const DEFAULT_LIVE_BACKOFF_MS: readonly number[] = [5_000, 15_000, 45_000, 120_000];
const DEFAULT_STAGGER_MS = 1_200;
const DEFAULT_CLOCK_DRIFT_CHECK_MS = 5_000;
const DEFAULT_CLOCK_DRIFT_THRESHOLD_MS = 15_000;

export class AutoResumeCoordinator {
  private readonly repo: Repo;
  private readonly runtime: AgentRuntime;
  private readonly scheduler: Scheduler;
  private readonly executors: Executors;
  private readonly notifications: AutoResumeCoordinatorDeps["notifications"];
  private readonly hostId: string;
  private readonly now: () => number;
  private readonly overrides: AutoResumeOverrides;
  private readonly liveBackoffMs: readonly number[];
  private readonly staggerMs: number;
  private readonly clockDriftCheckMs: number;
  private readonly clockDriftThresholdMs: number;

  private readonly scheduled = new Map<string, ScheduledEntry>();
  /** Parent coordinators deferred until their recovering child Assignments are back to running/settled. */
  private readonly deferredParents = new Map<string, { entry: ScheduledEntry; childAgentIds: Set<string> }>();
  private readonly waitingParentsByChild = new Map<string, Set<string>>();
  private readonly inFlight = new Map<string, ScheduledEntry>();
  private readonly readyQueue: string[] = [];
  private staggerTimer: ReturnType<typeof setTimeout> | null = null;
  private clockDriftTimer: ReturnType<typeof setInterval> | null = null;
  private lastClockTickAt = 0;
  private closed = false;

  constructor(deps: AutoResumeCoordinatorDeps) {
    this.repo = deps.repo;
    this.runtime = deps.runtime;
    this.scheduler = deps.scheduler;
    this.executors = deps.executors;
    this.notifications = deps.notifications;
    this.hostId = deps.hostId;
    this.now = deps.now ?? Date.now;
    this.overrides = deps.overrides ?? {};
    this.liveBackoffMs = deps.overrides?.liveBackoffMs ?? DEFAULT_LIVE_BACKOFF_MS;
    this.staggerMs = deps.overrides?.staggerMs ?? DEFAULT_STAGGER_MS;
    this.clockDriftCheckMs = deps.overrides?.clockDriftCheckMs ?? DEFAULT_CLOCK_DRIFT_CHECK_MS;
    this.clockDriftThresholdMs = deps.overrides?.clockDriftThresholdMs ?? DEFAULT_CLOCK_DRIFT_THRESHOLD_MS;
  }

  /** Effective global AutoResumeSettings merged with any runtime overrides. */
  settings(): AutoResumeSettings {
    const base = this.repo.autoResumeSettings();
    const ov = this.overrides;
    if (ov.enabled === false) return { ...base, mode: "off" };
    return {
      mode: ov.mode ?? base.mode,
      onHostRestart: ov.onHostRestart ?? base.onHostRestart,
      onLiveDisconnect: ov.onLiveDisconnect ?? base.onLiveDisconnect,
      freshnessWindowMs: ov.freshnessWindowMs ?? base.freshnessWindowMs,
      graceDelayMs: ov.graceDelayMs ?? base.graceDelayMs,
      maxAttempts: ov.maxAttempts ?? base.maxAttempts,
      crashLoopWindowMs: ov.crashLoopWindowMs ?? base.crashLoopWindowMs,
      maxConcurrent: ov.maxConcurrent ?? base.maxConcurrent,
      allowExpiredContextCarry: ov.allowExpiredContextCarry ?? base.allowExpiredContextCarry,
    };
  }

  /** Starts wall-clock sleep/wake drift detection and scans for Host-restart recovery candidates. */
  onHostStarted(): void {
    if (this.closed) return;
    this.startClockDriftMonitor();
    const cfg = this.settings();
    if (!cfg.onHostRestart) return;
    this.scanCandidates("host_restart");
  }

  /** Called when a turn finishes or disconnects live inside a running Host. */
  onTurnFinished(agentId: string, turn: Turn): void {
    if (this.closed || turn.status === "running") return;

    if (turn.interruptionKind === "user_stop") {
      this.releaseDeferredParentsForChild(agentId);
      return;
    }

    if (turn.status === "completed") {
      this.releaseDeferredParentsForChild(agentId);
      const ag = this.repo.agent(agentId);
      if (
        ag?.autoResumeState &&
        (ag.autoResumeState.status === "resuming" || ag.autoResumeState.status === "resumed")
      ) {
        this.runtime.setAutoResumeState(agentId, null);
      }
      return;
    }

    // A child active during a wake scan may need another attempt before its parents can run.
    try {
      const cfg = this.settings();
      if (turn.status === "failed" && turn.origin === "auto_resume") {
        this.handleAutoResumeTurnFailed(agentId, turn, cfg);
      } else if (inferTurnInterruptionKind(turn) === "transport_lost" && cfg.onLiveDisconnect) {
        this.evaluateAndScheduleAgent(agentId, "transport_lost", { useBackoff: true });
      }
    } finally {
      if (!this.scheduled.has(agentId)) this.releaseDeferredParentsForChild(agentId);
    }
  }

  /** Called when Desktop `powerMonitor` signals wake/unlock or Host detects a sleep wall-clock jump. */
  onPowerResume(_source: "desktop_ipc" | "clock_drift" = "desktop_ipc"): { woken: number; scheduled: number } {
    if (this.closed) return { woken: 0, scheduled: 0 };
    const cfg = this.settings();
    if (!cfg.onLiveDisconnect && !cfg.onHostRestart) return { woken: 0, scheduled: 0 };

    const now = this.now();
    let woken = 0;

    // 1. Accelerate any backoff-waiting scheduled entries to the short grace delay (or immediate).
    const fastRunAt = now + Math.min(cfg.graceDelayMs, 1_500);
    for (const entry of this.scheduled.values()) {
      if (entry.runAt > fastRunAt) {
        entry.trigger = "power_resume";
        entry.backoffIndex = 0;
        entry.runAt = fastRunAt;
        this.armEntryTimer(entry);
        this.persistScheduledState(entry, now);
        woken += 1;
      }
    }

    // 2. Re-scan recently disconnected/skipped agents (e.g. skipped while offline or executor unavailable).
    const newlyScheduled = cfg.onLiveDisconnect ? this.scanCandidates("power_resume") : 0;
    return { woken, scheduled: newlyScheduled };
  }

  /** Re-evaluates agents that were skipped solely because their executor was not ready yet (preserving DAG order). */
  onExecutorsUpdated(): void {
    if (this.closed) return;
    const cfg = this.settings();
    if (!cfg.onHostRestart && !cfg.onLiveDisconnect) return;
    const hasReadySkipped = this.repo
      .agents()
      .some(
        (agent) =>
          !agent.archived &&
          !isNativeSubagent(agent) &&
          agent.autoResumeState?.status === "skipped" &&
          agent.autoResumeState.reason === "executor_unavailable" &&
          (this.executors.info(agent.executor)?.readiness.status === "ready" ||
            this.executors.info(agent.executor)?.readiness.status === "partial"),
      );
    if (hasReadySkipped) {
      this.scanCandidates("host_restart");
    }
  }

  /**
   * Cancels pending auto-resume work silently when a user/operator takes explicit action
   * (`agent.send`, `agent.stop`, `agent.archive`, `agent.reconcileUnknown`, `workRun.*`, etc.).
   */
  onManualActivity(agentId: string): void {
    const checking = this.cancelReconciliation(agentId);
    this.unschedule(agentId);
    this.removeDeferredParent(agentId);
    this.releaseDeferredParentsForChild(agentId);
    const ag = this.repo.agent(agentId);
    if (
      ag?.autoResumeState &&
      (ag.autoResumeState.status === "scheduled" ||
        ag.autoResumeState.status === "skipped" ||
        (checking && ag.autoResumeState.status === "reconciling"))
    ) {
      this.runtime.setAutoResumeState(agentId, null);
    }
  }

  /** Re-evaluates or cancels an Agent's pending auto-resume when its per-conversation override changes. */
  onAgentOverrideChanged(agentId: string): void {
    if (this.closed) return;
    const agent = this.repo.agent(agentId);
    if (!agent) return;
    const effective = effectiveAgentAutoResumeMode(this.settings(), agent.autoResume);
    if (effective === "off") {
      this.cancel(agentId);
    }
  }

  /** Explicit operator command: cancel one Agent's pending auto-resume, or all pending entries. */
  cancel(agentId?: string): { cancelled: number } {
    const targets = new Set(agentId ? [agentId] : [...this.scheduled.keys(), ...this.deferredParents.keys()]);
    if (!agentId) {
      for (const entry of this.inFlight.values()) {
        if (entry.reconcilingChildren) targets.add(entry.agentId);
      }
    }
    let cancelled = 0;
    const now = this.now();
    for (const id of targets) {
      const entry = this.scheduled.get(id) ?? this.cancelReconciliation(id);
      const deferred = this.deferredParents.get(id);
      if (entry) {
        this.unschedule(id);
        this.persistState(id, {
          rootTurnId: entry.rootTurnId,
          trigger: entry.trigger,
          tier: entry.tier,
          status: "cancelled",
          attempt: entry.attempt,
          maxAttempts: entry.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: now,
          reason: "cancelled_by_user",
          ...(entry.toolNames.length > 0 ? { toolNames: entry.toolNames } : {}),
        });
        cancelled += 1;
      } else if (deferred) {
        this.removeDeferredParent(id);
        const ag = this.repo.agent(id);
        if (ag?.autoResumeState) {
          this.persistState(id, {
            ...ag.autoResumeState,
            status: "cancelled",
            runAt: null,
            updatedAt: now,
            reason: "cancelled_by_user",
          });
        }
        cancelled += 1;
      } else {
        const ag = this.repo.agent(id);
        if (ag?.autoResumeState?.status === "scheduled") {
          this.persistState(id, {
            ...ag.autoResumeState,
            status: "cancelled",
            runAt: null,
            updatedAt: now,
            reason: "cancelled_by_user",
          });
          cancelled += 1;
        }
      }
      // Bulk cancellation already includes every waiter. Do not arm them in between cancellations.
      if (agentId) this.releaseDeferredParentsForChild(id);
    }
    return { cancelled };
  }

  /** Explicit operator command: skip countdown/backoff and trigger scheduled auto-resume immediately. */
  triggerNow(agentId?: string): { triggered: number } {
    if (this.closed) return { triggered: 0 };
    const targets = agentId ? [agentId] : [...this.scheduled.keys()];
    let triggered = 0;
    for (const id of targets) {
      const entry = this.scheduled.get(id);
      if (!entry) continue;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.runAt = this.now();
      this.enqueueReady(id);
      triggered += 1;
    }
    if (triggered > 0) this.pumpReadyQueue();
    return { triggered };
  }

  /** Releases all timers cleanly during Host shutdown. */
  close(): void {
    this.closed = true;
    for (const entry of this.scheduled.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.scheduled.clear();
    this.inFlight.clear();
    this.deferredParents.clear();
    this.waitingParentsByChild.clear();
    this.readyQueue.length = 0;
    if (this.staggerTimer) {
      clearTimeout(this.staggerTimer);
      this.staggerTimer = null;
    }
    if (this.clockDriftTimer) {
      clearInterval(this.clockDriftTimer);
      this.clockDriftTimer = null;
    }
  }

  // ── Scanning & DAG Ordering ──

  private scanCandidates(defaultTrigger: AutoResumeTrigger): number {
    const agents = this.repo.agents().filter((a) => !a.archived && !isNativeSubagent(a));
    if (agents.length === 0) return 0;
    const agentsById = new Map(agents.map((a) => [a.id, a]));
    const settings = this.settings();
    const candidates = agents.filter(
      (agent) =>
        effectiveAgentAutoResumeMode(settings, agent.autoResume) !== "off" &&
        !this.scheduled.has(agent.id) &&
        !this.deferredParents.has(agent.id) &&
        !this.inFlight.has(agent.id) &&
        !this.runtime.isActive(agent.id) &&
        !this.runtime.isStarting(agent.id),
    );
    // A live retry can join an existing countdown between scans without adding a new candidate.
    if (!candidates.length && this.scheduled.size + this.deferredParents.size + this.inFlight.size < 2) return 0;
    const latest = candidates.length ? this.repo.latestTurnsForResume(candidates.map((agent) => agent.id)) : null;
    const held = new Map<string, WorkRun>();
    for (const run of candidates.length ? this.scheduler.liveRuns() : []) {
      if (run.status === "held" && run.trigger === "interactive" && run.agentId && !held.has(run.agentId)) {
        held.set(run.agentId, run);
      }
    }

    // Build parent → child map from Orchestration assignments so children always recover before parents.
    const assignments = this.repo.assignments();
    const childrenByParent = new Map<string, Set<string>>();
    const parentsByChild = new Map<string, Set<string>>();
    const depthByAgent = new Map<string, number>();

    for (const asgn of assignments) {
      // Skip completed historical assignments and remote-host children (never trigger local onTurnFinished).
      if (asgn.status === "completed") continue;
      const childId = asgn.toAgent?.agentId;
      if (!childId || asgn.toAgent?.hostId !== this.hostId || asgn.fromAgent.hostId !== this.hostId) continue;
      if (!agentsById.has(childId)) continue;
      const parentId = asgn.fromAgent.agentId;
      if (parentId === "operator") continue;
      const set = childrenByParent.get(parentId) ?? new Set<string>();
      set.add(childId);
      childrenByParent.set(parentId, set);
      const parents = parentsByChild.get(childId) ?? new Set<string>();
      parents.add(parentId);
      parentsByChild.set(childId, parents);
    }

    const computeDepth = (agentId: string, seen = new Set<string>()): number => {
      const cached = depthByAgent.get(agentId);
      if (cached !== undefined) return cached;
      if (seen.has(agentId)) return 0;
      seen.add(agentId);
      const ag = agentsById.get(agentId);
      const parents = parentsByChild.get(agentId);
      const lineage = ag?.parentId ?? ag?.spawnedByAgentId;
      let depth = 0;
      for (const parentId of parents ?? (lineage ? [lineage] : [])) {
        depth = Math.max(depth, 1 + computeDepth(parentId, seen));
      }
      seen.delete(agentId);
      depthByAgent.set(agentId, depth);
      return depth;
    };

    // Deepest leaf children first, standalone agents next, parent coordinators last.
    const sorted = [...agents].sort((a, b) => computeDepth(b.id) - computeDepth(a.id) || b.updatedAt - a.updatedAt);

    // Only wait on earlier recoveries in this order. A malformed back edge cannot form a wait cycle.
    const recovering = new Set<string>();
    let newlyScheduled = 0;

    for (const agent of sorted) {
      const childIds = childrenByParent.get(agent.id);
      const active = this.inFlight.get(agent.id);
      if (active) {
        if (active.reconcilingChildren) {
          active.reconcilingChildren.clear();
          for (const child of childIds ?? []) {
            if (recovering.has(child)) active.reconcilingChildren.add(child);
          }
        }
        recovering.add(agent.id);
        continue;
      }
      const pending = this.scheduled.get(agent.id) ?? this.deferredParents.get(agent.id)?.entry;
      if (pending) {
        // A child can become eligible while its parent is counting down or queued for a slot.
        for (const child of childIds ?? []) {
          if (recovering.has(child)) this.waitForChild(pending, child);
        }
        recovering.add(agent.id);
        continue;
      }
      const latestTurn = latest?.get(agent.id) ?? null;
      if (latestTurn === "unreadable") continue;
      const heldRun = held.get(agent.id) ?? null;
      if (!heldRun && (!latestTurn || latestTurn.status === "completed")) continue;
      const candidate = { agent, settings, latestTurn, heldRun };
      const waitFor = childIds ? [...childIds].filter((id) => recovering.has(id) || this.runtime.isActive(id)) : [];
      if (this.evaluateAndScheduleAgent(agent.id, defaultTrigger, { useBackoff: false, candidate, waitFor })) {
        recovering.add(agent.id);
        // Deferring an existing parent must not offset its newly scheduled child on wake.
        if (!waitFor.length) newlyScheduled++;
      }
    }
    return newlyScheduled;
  }

  private waitForChild(entry: ScheduledEntry, child: string): void {
    const deferred = this.deferredParents.get(entry.agentId) ?? { entry, childAgentIds: new Set<string>() };
    if (deferred.childAgentIds.has(child)) return;
    deferred.childAgentIds.add(child);
    this.deferredParents.set(entry.agentId, deferred);
    const parents = this.waitingParentsByChild.get(child) ?? new Set<string>();
    parents.add(entry.agentId);
    this.waitingParentsByChild.set(child, parents);
    if (this.scheduled.has(entry.agentId)) {
      this.unschedule(entry.agentId);
      this.persistScheduledState(entry, this.now());
    }
  }

  private removeDeferredParent(agentId: string): void {
    const deferred = this.deferredParents.get(agentId);
    if (!deferred) return;
    this.deferredParents.delete(agentId);
    for (const child of deferred.childAgentIds) {
      const parents = this.waitingParentsByChild.get(child);
      parents?.delete(agentId);
      if (!parents?.size) this.waitingParentsByChild.delete(child);
    }
  }

  private releaseDeferredParentsForChild(childAgentId: string): void {
    // Recheck only direct waiters. A parent that no longer qualifies has no future
    // dispatch or turn callback, so propagate that outcome up the chain now.
    const settled = [childAgentId];
    for (const child of settled) {
      const parents = this.waitingParentsByChild.get(child);
      if (!parents) continue;
      this.waitingParentsByChild.delete(child);
      for (const parentId of parents) {
        const deferred = this.deferredParents.get(parentId);
        if (!deferred?.childAgentIds.delete(child) || deferred.childAgentIds.size) continue;
        this.deferredParents.delete(parentId);
        try {
          if (this.evaluateAndScheduleAgent(parentId, deferred.entry.trigger, { useBackoff: false })) continue;
        } catch (err) {
          this.recordRecoveryFailure(deferred.entry, err);
        }
        settled.push(parentId);
      }
    }
  }

  // ── Eligibility & Scheduling ──

  private inspectAgentEligibility(
    agent: Agent,
    defaultTrigger: AutoResumeTrigger,
    candidate?: ResumeCandidate,
  ):
    | { kind: "none" }
    | {
        kind: "skip";
        rootTurnId: string;
        trigger: AutoResumeTrigger;
        tier: AutoResumeTier;
        attempt: number;
        maxAttempts: number;
        reason: string;
        notify?: boolean;
        toolNames?: string[];
      }
    | {
        kind: "exhausted";
        rootTurnId: string;
        trigger: AutoResumeTrigger;
        tier: AutoResumeTier;
        attempt: number;
        maxAttempts: number;
        reason: string;
        toolNames?: string[];
      }
    | {
        kind: "eligible";
        rootTurnId: string;
        trigger: AutoResumeTrigger;
        tier: AutoResumeTier;
        priorAttempts: number;
        maxAttempts: number;
        toolNames: string[];
      } {
    const cfg = candidate?.settings ?? this.settings();
    const effectiveMode = effectiveAgentAutoResumeMode(cfg, agent.autoResume);
    if (effectiveMode === "off") return { kind: "none" };
    if (agent.archived || isNativeSubagent(agent)) return { kind: "none" };
    if (this.runtime.isActive(agent.id) || this.runtime.isStarting(agent.id)) return { kind: "none" };

    const now = this.now();
    // Check held interactive run first (Tier A — never sent to native CLI before restart).
    const heldRun = candidate ? candidate.heldRun : this.scheduler.heldRunForAgent(agent.id)?.run;
    const latestTurn = candidate
      ? candidate.latestTurn
      : (this.repo.latestTurnsForResume([agent.id]).get(agent.id) ?? null);
    if (latestTurn === "unreadable") return { kind: "none" };

    // Does the agent have an unresolved unknown/interrupted turn from disconnect/restart,
    // or a transient failed auto-resume turn eligible for backoff retry?
    const inferredKind = latestTurn ? inferTurnInterruptionKind(latestTurn) : null;
    const isTransientFailedAutoResume = (() => {
      if (!latestTurn || latestTurn.status !== "failed" || latestTurn.origin !== "auto_resume") return false;
      if (inferredKind === "user_stop") return false;
      const errItem = [...this.repo.itemsForTurns(agent.id, [latestTurn.id], false)]
        .reverse()
        .find((i) => i.kind === "error");
      const code = errItem?.code ?? "start_failed";
      if (code === "transport_lost" || code === "start_failed" || code === "network_error" || code === "overloaded") {
        return true;
      }
      if (code === "session_expired" && cfg.allowExpiredContextCarry && !agent.nativeRef) return true;
      return false;
    })();
    const resumableTurn =
      latestTurn &&
      (((latestTurn.status === "interrupted" || latestTurn.status === "unknown") &&
        isAutoResumableInterruption(inferredKind)) ||
        isTransientFailedAutoResume);

    if (!resumableTurn && !heldRun) {
      return { kind: "none" };
    }

    const ws = this.repo.workspace(agent.workspaceId);
    // If only a held run exists (previous turn completed cleanly before restart):
    if (!resumableTurn && heldRun) {
      if (agent.autoResumeState?.rootTurnId === heldRun.id && agent.autoResumeState.status === "cancelled") {
        return { kind: "none" };
      }
      const heldAge = now - (heldRun.createdAt || now);
      if (heldAge > cfg.freshnessWindowMs) return { kind: "none" };
      if (!ws || ws.unavailable) {
        return {
          kind: "skip",
          rootTurnId: heldRun.id,
          trigger: defaultTrigger,
          tier: "not_dispatched",
          attempt: 0,
          maxAttempts: cfg.maxAttempts,
          reason: "workspace_unavailable",
        };
      }
      const execInfo = this.executors.info(agent.executor);
      if (!execInfo || (execInfo.readiness.status !== "ready" && execInfo.readiness.status !== "partial")) {
        return {
          kind: "skip",
          rootTurnId: heldRun.id,
          trigger: defaultTrigger,
          tier: "not_dispatched",
          attempt: 0,
          maxAttempts: cfg.maxAttempts,
          reason: "executor_unavailable",
        };
      }
      return {
        kind: "eligible",
        rootTurnId: heldRun.id,
        trigger: defaultTrigger,
        tier: "not_dispatched",
        priorAttempts: 0,
        maxAttempts: cfg.maxAttempts,
        toolNames: [],
      };
    }

    // Resumable interrupted/unknown turn!
    if (!latestTurn) return { kind: "none" };
    const turn = latestTurn;
    const trigger: AutoResumeTrigger =
      defaultTrigger === "power_resume"
        ? "power_resume"
        : inferredKind === "transport_lost"
          ? "transport_lost"
          : inferredKind === "host_crash"
            ? "host_crash"
            : "host_restart";

    const interruptedAt = turn.endedAt ?? turn.startedAt;
    if (now - interruptedAt > cfg.freshnessWindowMs) {
      return { kind: "none" };
    }

    // Determine root turn anchoring the retry chain.
    const rootTurnId = turn.autoResumeOfTurnId ?? turn.id;
    // If the operator already explicitly cancelled this exact interruption chain, respect it.
    if (agent.autoResumeState?.rootTurnId === rootTurnId && agent.autoResumeState.status === "cancelled") {
      return { kind: "none" };
    }

    // Neither a replay nor an automatic continuation can restore a Live grant.
    if (hasComputerLiveInput(this.repo.itemsForTurns(agent.id, [turn.id], false))) return { kind: "none" };

    const persistedAttempts = agent.autoResumeState?.rootTurnId === rootTurnId ? agent.autoResumeState.attempt : 0;
    const priorAttempts = Math.max(this.repo.autoResumeAttempts(agent.id, rootTurnId), persistedAttempts);

    // Classify tier.
    const originalRun = this.scheduler.runRecordForTurn(turn.id);
    const wasNeverDispatched =
      turn.status === "interrupted" &&
      (turn.nativeDispatched === false ||
        (originalRun !== null && originalRun.run.dispatchAt === null) ||
        (turn.message?.includes("before dispatch") ?? false) ||
        (turn.message?.includes("before this turn started") ?? false));

    const toolNames = turn.interruptedToolNames ?? agent.autoResumeState?.toolNames ?? [];
    // An aggressive settlement writes an interrupted turn. Waiting for a child
    // must not turn that unconfirmed outcome into a clean continuation.
    const pendingAggressive =
      agent.autoResumeState?.rootTurnId === rootTurnId &&
      agent.autoResumeState.status === "scheduled" &&
      agent.autoResumeState.tier === "unknown_aggressive";
    const tier: AutoResumeTier = isTransientFailedAutoResume
      ? (agent.autoResumeState?.tier ?? "clean_interrupted")
      : wasNeverDispatched
        ? "not_dispatched"
        : turn.status === "interrupted" && !turn.interruptedWithOpenTool && !pendingAggressive
          ? "clean_interrupted"
          : "unknown_aggressive";

    // Hard redline 1: Never bypass human approval or question prompts.
    if (turn.interruptedWaitingForHuman) {
      return {
        kind: "skip",
        rootTurnId,
        trigger,
        tier,
        attempt: priorAttempts,
        maxAttempts: cfg.maxAttempts,
        reason: "awaiting_human",
        notify: true,
        toolNames,
      };
    }

    // Hard redline 2: Crash-loop circuit breaker (a dispatched auto-resumed turn died again quickly).
    if (turn.origin === "auto_resume" && !isTransientFailedAutoResume && turn.endedAt != null) {
      const lifetimeMs = Math.max(0, turn.endedAt - turn.startedAt);
      if (lifetimeMs < cfg.crashLoopWindowMs) {
        return {
          kind: "exhausted",
          rootTurnId,
          trigger,
          tier,
          attempt: Math.max(1, priorAttempts),
          maxAttempts: cfg.maxAttempts,
          reason: "crash_loop_detected",
          toolNames,
        };
      }
    }

    // Hard redline 3: Attempt budget exhausted.
    if (priorAttempts >= cfg.maxAttempts) {
      return {
        kind: "exhausted",
        rootTurnId,
        trigger,
        tier,
        attempt: priorAttempts,
        maxAttempts: cfg.maxAttempts,
        reason: "max_attempts_reached",
        toolNames,
      };
    }

    // Pre-flight environment checks.
    if (!ws || ws.unavailable) {
      return {
        kind: "skip",
        rootTurnId,
        trigger,
        tier,
        attempt: priorAttempts,
        maxAttempts: cfg.maxAttempts,
        reason: "workspace_unavailable",
        toolNames,
      };
    }
    const execInfo = this.executors.info(agent.executor);
    if (!execInfo || (execInfo.readiness.status !== "ready" && execInfo.readiness.status !== "partial")) {
      return {
        kind: "skip",
        rootTurnId,
        trigger,
        tier,
        attempt: priorAttempts,
        maxAttempts: cfg.maxAttempts,
        reason: "executor_unavailable",
        toolNames,
      };
    }
    if (tier !== "not_dispatched") {
      const adapter = this.executors.adapter(agent.executor);
      const canResume = Boolean(adapter?.capabilities().resume && agent.nativeRef);
      if (!canResume && !cfg.allowExpiredContextCarry) {
        return {
          kind: "skip",
          rootTurnId,
          trigger,
          tier,
          attempt: priorAttempts,
          maxAttempts: cfg.maxAttempts,
          reason: "not_resumable",
          toolNames,
        };
      }
    }

    return {
      kind: "eligible",
      rootTurnId,
      trigger,
      tier,
      priorAttempts,
      maxAttempts: cfg.maxAttempts,
      toolNames,
    };
  }

  private evaluateAndScheduleAgent(
    agentId: string,
    defaultTrigger: AutoResumeTrigger,
    opts: { useBackoff: boolean; backoffIndex?: number; candidate?: ResumeCandidate; waitFor?: string[] },
  ): boolean {
    if (this.closed || this.inFlight.has(agentId)) return false;
    const agent = opts.candidate?.agent ?? this.repo.agent(agentId);
    if (!agent) return false;
    const result = this.inspectAgentEligibility(agent, defaultTrigger, opts.candidate);
    const now = this.now();

    if (result.kind === "none") {
      if (agent.autoResumeState?.status === "scheduled") this.runtime.setAutoResumeState(agentId, null);
      return false;
    }
    if (result.kind === "skip") {
      const prev = agent.autoResumeState;
      const unchanged =
        prev?.rootTurnId === result.rootTurnId && prev.status === "skipped" && prev.reason === result.reason;
      if (!unchanged) {
        this.persistState(agentId, {
          rootTurnId: result.rootTurnId,
          trigger: result.trigger,
          tier: result.tier,
          status: "skipped",
          attempt: result.attempt,
          maxAttempts: result.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: now,
          reason: result.reason,
          ...(result.toolNames?.length ? { toolNames: result.toolNames } : {}),
        });
        if (result.notify) {
          this.notifySkippedOrExhausted(agent, result.reason, false);
        }
      }
      return false;
    }
    if (result.kind === "exhausted") {
      const prev = agent.autoResumeState;
      const unchanged =
        prev?.rootTurnId === result.rootTurnId && prev.status === "exhausted" && prev.reason === result.reason;
      if (!unchanged) {
        this.persistState(agentId, {
          rootTurnId: result.rootTurnId,
          trigger: result.trigger,
          tier: result.tier,
          status: "exhausted",
          attempt: result.attempt,
          maxAttempts: result.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: now,
          reason: result.reason,
          ...(result.toolNames?.length ? { toolNames: result.toolNames } : {}),
        });
        this.notifySkippedOrExhausted(agent, result.reason, true);
      }
      return false;
    }

    const cfg = opts.candidate?.settings ?? this.settings();
    const backoffIndex = opts.backoffIndex ?? 0;
    const delayMs = opts.useBackoff
      ? (this.liveBackoffMs[Math.min(backoffIndex, this.liveBackoffMs.length - 1)] ?? cfg.graceDelayMs)
      : cfg.graceDelayMs;
    const runAt = now + Math.max(0, delayMs);

    const existing = this.scheduled.get(agentId);
    if (existing?.timer) clearTimeout(existing.timer);

    const entry: ScheduledEntry = {
      agentId,
      rootTurnId: result.rootTurnId,
      trigger: result.trigger,
      tier: result.tier,
      toolNames: result.toolNames,
      attempt: result.priorAttempts,
      maxAttempts: result.maxAttempts,
      backoffIndex,
      runAt,
      timer: null,
    };
    const waiting = opts.waitFor?.length ? opts.waitFor : null;
    if (waiting) {
      for (const child of waiting) this.waitForChild(entry, child);
    } else {
      this.scheduled.set(agentId, entry);
    }
    this.persistScheduledState(entry, now);
    if (!waiting) this.armEntryTimer(entry);
    return true;
  }

  private persistScheduledState(entry: ScheduledEntry, now: number): void {
    const waiting = this.deferredParents.has(entry.agentId);
    this.persistState(entry.agentId, {
      rootTurnId: entry.rootTurnId,
      trigger: entry.trigger,
      tier: entry.tier,
      status: "scheduled",
      attempt: entry.attempt,
      maxAttempts: entry.maxAttempts,
      scheduledAt: now,
      runAt: waiting ? null : entry.runAt,
      updatedAt: now,
      reason: waiting ? "waiting_for_child_workers" : null,
      ...(entry.toolNames.length > 0 ? { toolNames: entry.toolNames } : {}),
    });
  }

  private armEntryTimer(entry: ScheduledEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const waitMs = Math.max(0, entry.runAt - this.now());
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (this.closed || this.scheduled.get(entry.agentId) !== entry) return;
      try {
        this.enqueueReady(entry.agentId);
        this.pumpReadyQueue();
      } catch (err) {
        console.error(`[auto-resume] timer dispatch failed (${entry.agentId}):`, err);
      }
    }, waitMs);
    entry.timer.unref?.();
  }

  private enqueueReady(agentId: string): void {
    if (!this.readyQueue.includes(agentId)) {
      this.readyQueue.push(agentId);
    }
  }

  private unschedule(agentId: string): void {
    const entry = this.scheduled.get(agentId);
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.scheduled.delete(agentId);
    const idx = this.readyQueue.indexOf(agentId);
    if (idx >= 0) this.readyQueue.splice(idx, 1);
  }

  private cancelReconciliation(agentId: string): ScheduledEntry | undefined {
    const entry = this.inFlight.get(agentId);
    if (!entry?.reconcilingChildren) return;
    this.inFlight.delete(agentId);
    if (this.readyQueue.length) this.scheduleNextPump();
    return entry;
  }

  private pumpReadyQueue(): void {
    if (this.closed) return;
    const cfg = this.settings();
    while (this.inFlight.size < cfg.maxConcurrent && this.readyQueue.length > 0) {
      const nextId = this.readyQueue.shift();
      if (nextId === undefined) break;
      const entry = this.scheduled.get(nextId);
      if (!entry) continue;
      this.scheduled.delete(nextId);
      this.inFlight.set(nextId, entry);
      void this.executeEntry(entry)
        .catch((err) => this.recordRecoveryFailure(entry, err))
        .finally(() => {
          // A cancelled or deferred check already yielded its slot, possibly to a newer attempt.
          if (this.inFlight.get(nextId) === entry) {
            this.inFlight.delete(nextId);
            if (!this.closed && !this.scheduled.has(nextId)) this.releaseDeferredParentsForChild(nextId);
          }
          if (!this.closed && this.readyQueue.length > 0) {
            this.scheduleNextPump();
          }
        });
      // Stagger subsequent parallel launches gently when multiple agents recover together.
      if (this.readyQueue.length > 0 && this.inFlight.size < cfg.maxConcurrent && this.staggerMs > 0) {
        this.scheduleNextPump();
        break;
      }
    }
  }

  private scheduleNextPump(): void {
    if (this.staggerTimer || this.closed) return;
    const delay = Math.max(0, this.staggerMs);
    this.staggerTimer = setTimeout(() => {
      this.staggerTimer = null;
      try {
        this.pumpReadyQueue();
      } catch (err) {
        console.error("[auto-resume] staggered pump failed:", err);
      }
    }, delay);
    this.staggerTimer.unref?.();
  }

  // ── Core Execution Pipeline ──

  private recordRecoveryFailure(entry: ScheduledEntry, err: unknown): void {
    console.error(`[auto-resume] recovery failed (${entry.agentId}):`, err);
    if (this.closed) return;
    const now = this.now();
    this.persistState(entry.agentId, {
      rootTurnId: entry.rootTurnId,
      trigger: entry.trigger,
      tier: entry.tier,
      status: "skipped",
      attempt: entry.attempt,
      maxAttempts: entry.maxAttempts,
      scheduledAt: now,
      runAt: null,
      updatedAt: now,
      reason: "recovery_failed",
    });
  }

  private async executeEntry(entry: ScheduledEntry): Promise<void> {
    if (this.closed) return;
    const agent = this.repo.agent(entry.agentId);
    if (!agent) return;

    const cfg = this.settings();
    const effectiveMode = effectiveAgentAutoResumeMode(cfg, agent.autoResume);
    if (effectiveMode === "off" || agent.archived || isNativeSubagent(agent)) {
      this.runtime.setAutoResumeState(agent.id, null);
      return;
    }
    if (this.runtime.isBusyForConfig(agent.id)) {
      this.runtime.setAutoResumeState(agent.id, null);
      return;
    }

    // Re-check eligibility right before executing (user may have changed state during countdown).
    const latestTurn = this.repo.latestTurnsForResume([agent.id]).get(agent.id) ?? null;
    if (latestTurn === "unreadable") {
      this.runtime.setAutoResumeState(agent.id, null);
      return;
    }
    const heldRun = this.scheduler.heldRunForAgent(agent.id)?.run ?? null;
    const freshCheck = this.inspectAgentEligibility(agent, entry.trigger, {
      agent,
      settings: cfg,
      latestTurn,
      heldRun,
    });
    if (freshCheck.kind !== "eligible") {
      if (freshCheck.kind === "none" && agent.autoResumeState?.status === "scheduled") {
        this.runtime.setAutoResumeState(agent.id, null);
      }
      if (freshCheck.kind === "skip" || freshCheck.kind === "exhausted") {
        const now = this.now();
        this.persistState(agent.id, {
          rootTurnId: freshCheck.rootTurnId,
          trigger: freshCheck.trigger,
          tier: freshCheck.tier,
          status: freshCheck.kind === "skip" ? "skipped" : "exhausted",
          attempt: freshCheck.attempt,
          maxAttempts: freshCheck.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: now,
          reason: freshCheck.reason,
          ...(freshCheck.toolNames?.length ? { toolNames: freshCheck.toolNames } : {}),
        });
        if (freshCheck.kind === "exhausted" || freshCheck.notify) {
          this.notifySkippedOrExhausted(agent, freshCheck.reason, freshCheck.kind === "exhausted");
        }
      }
      return;
    }

    const now = this.now();

    // ── Path A1: Held interactive run with no blocking unknown/interrupted turn ──
    if (freshCheck.tier === "not_dispatched" && heldRun && (!latestTurn || latestTurn.status === "completed")) {
      const resumed = this.scheduler.resumeHeldRun(heldRun.id);
      this.persistState(agent.id, {
        rootTurnId: freshCheck.rootTurnId,
        trigger: freshCheck.trigger,
        tier: "not_dispatched",
        status: resumed ? "resumed" : "skipped",
        attempt: resumed ? 1 : 0,
        maxAttempts: freshCheck.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: this.now(),
        reason: resumed ? "Resumed restart-held queued task" : "authorization_revoked",
      });
      return;
    }

    if (!latestTurn) return;

    // Older resume attempts lost their schedule binding. The root run still
    // owns the original revision and grant, even after another disconnect.
    const originalRun =
      this.scheduler.runRecordForTurn(freshCheck.rootTurnId) ??
      (freshCheck.rootTurnId !== latestTurn.id ? this.scheduler.runRecordForTurn(latestTurn.id) : null);
    if (originalRun && !this.scheduler.scheduleGrantValid(originalRun)) {
      this.persistState(agent.id, {
        rootTurnId: freshCheck.rootTurnId,
        trigger: freshCheck.trigger,
        tier: freshCheck.tier,
        status: "skipped",
        attempt: freshCheck.priorAttempts,
        maxAttempts: freshCheck.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: this.now(),
        reason: "schedule_disabled",
      });
      return;
    }

    let resolvedTier: AutoResumeTier = freshCheck.tier;

    // ── Step 1: Non-destructive native history reconciliation when turn is `unknown` ──
    if (latestTurn.status === "unknown" || agent.state === "unknown") {
      const children = new Set<string>();
      entry.reconcilingChildren = children;
      this.persistState(agent.id, {
        rootTurnId: freshCheck.rootTurnId,
        trigger: freshCheck.trigger,
        tier: resolvedTier,
        status: "reconciling",
        attempt: freshCheck.priorAttempts,
        maxAttempts: freshCheck.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: this.now(),
        reason: null,
        ...(freshCheck.toolNames.length > 0 ? { toolNames: freshCheck.toolNames } : {}),
      });
      try {
        const check = await this.runtime.reconcileUnknown(agent.id, "check");
        if (this.inFlight.get(agent.id) !== entry) return;
        if (check.settledAs === "completed") {
          delete entry.reconcilingChildren;
          // Native runtime already finished the turn! No redundant resume prompt needed.
          // If a restart-held run or pending follow-up is waiting behind it, advance it cleanly.
          const waitingHeld = this.scheduler.heldRunForAgent(agent.id);
          if (waitingHeld) {
            this.scheduler.resumeHeldRun(waitingHeld.run.id);
          } else {
            const pending = pendingFollowUps(this.repo.items(agent.id));
            if (pending[0]) {
              const followCmdId = autoResumeCommandId(freshCheck.rootTurnId, freshCheck.priorAttempts + 1);
              try {
                this.scheduler.admitAutoResume(
                  { type: "agent.followUp.continue", commandId: followCmdId, agentId: agent.id, itemId: pending[0].id },
                  originalRun,
                );
              } catch {
                // Follow-up stays cleanly held if authorization changed
              }
            }
          }
          this.persistState(agent.id, {
            rootTurnId: freshCheck.rootTurnId,
            trigger: freshCheck.trigger,
            tier: "clean_interrupted",
            status: "resumed",
            attempt: freshCheck.priorAttempts,
            maxAttempts: freshCheck.maxAttempts,
            scheduledAt: now,
            runAt: null,
            updatedAt: this.now(),
            reason: "recovered_from_native_history",
          });
          return;
        }
        if (check.settledAs === "interrupted") {
          // Native history proved a clean interruption with no open tool!
          resolvedTier = "clean_interrupted";
        } else {
          // Still unconfirmed (`unknown`).
          if (effectiveMode === "safe" || (latestTurn.interruptedWithOpenTool && latestTurn.poolRecovery)) {
            this.persistState(agent.id, {
              rootTurnId: freshCheck.rootTurnId,
              trigger: freshCheck.trigger,
              tier: "unknown_aggressive",
              status: "skipped",
              attempt: freshCheck.priorAttempts,
              maxAttempts: freshCheck.maxAttempts,
              scheduledAt: now,
              runAt: null,
              updatedAt: this.now(),
              reason: "unconfirmed_side_effects",
              ...(freshCheck.toolNames.length > 0 ? { toolNames: freshCheck.toolNames } : {}),
            });
            this.notifySkippedOrExhausted(agent, "unconfirmed_side_effects", false);
            return;
          }
          // Aggressive mode: explicitly settle & release the unknown turn with full audit trail.
          await this.runtime.reconcileUnknown(agent.id, "settle", {
            reason: "Auto-resume (aggressive) released unconfirmed turn after disconnect",
          });
          if (this.inFlight.get(agent.id) !== entry) return;
          resolvedTier = "unknown_aggressive";
        }
      } catch (err) {
        if (this.inFlight.get(agent.id) !== entry) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.persistState(agent.id, {
          rootTurnId: freshCheck.rootTurnId,
          trigger: freshCheck.trigger,
          tier: resolvedTier,
          status: "skipped",
          attempt: freshCheck.priorAttempts,
          maxAttempts: freshCheck.maxAttempts,
          scheduledAt: now,
          runAt: null,
          updatedAt: this.now(),
          reason: msg,
        });
        return;
      } finally {
        delete entry.reconcilingChildren;
      }

      // Only children still recovering after the await can block this admission.
      for (const child of children) {
        if (this.scheduled.has(child) || this.deferredParents.has(child) || this.inFlight.has(child)) {
          this.waitForChild(entry, child);
        }
      }
      if (this.deferredParents.has(agent.id)) {
        this.inFlight.delete(agent.id);
        entry.tier = resolvedTier;
        this.persistScheduledState(entry, this.now());
        return;
      }
    }

    if (this.closed) return;

    // ── Step 2: Prepare dispatch payload (Tier A replays original input; Tier B/C send guarded continuation) ──
    const nextAttempt = freshCheck.priorAttempts + 1;
    const commandId = autoResumeCommandId(freshCheck.rootTurnId, nextAttempt);
    let text: string;
    let mentions: Mention[] = [];
    let attachments: AttachmentRef[] | undefined;

    if (resolvedTier === "not_dispatched") {
      const turnItems = this.repo.itemsForTurns(agent.id, [latestTurn.id], false);
      const userMsg = turnItems.find((i) => i.kind === "user_message");
      if (userMsg) {
        text = userMsg.text;
        mentions = userMsg.mentions;
        attachments = userMsg.attachments;
      } else {
        text = buildAutoResumePrompt({ tier: "clean_interrupted", trigger: freshCheck.trigger });
      }
    } else {
      text = buildAutoResumePrompt({
        tier: resolvedTier === "unknown_aggressive" ? "unknown_aggressive" : "clean_interrupted",
        trigger: freshCheck.trigger,
        toolNames: freshCheck.toolNames,
      });
    }

    this.persistState(agent.id, {
      rootTurnId: freshCheck.rootTurnId,
      trigger: freshCheck.trigger,
      tier: resolvedTier,
      status: "resuming",
      attempt: nextAttempt,
      maxAttempts: freshCheck.maxAttempts,
      scheduledAt: now,
      runAt: null,
      updatedAt: this.now(),
      reason: null,
      ...(freshCheck.toolNames.length > 0 ? { toolNames: freshCheck.toolNames } : {}),
    });

    try {
      const admitted = this.scheduler.admitAutoResume(
        {
          type: "agent.send",
          commandId,
          agentId: agent.id,
          text,
          mentions,
          ...(attachments?.length ? { attachments } : {}),
          mode: "queue",
        },
        originalRun,
        {
          origin: "auto_resume",
          autoResumeOfTurnId: freshCheck.rootTurnId,
          autoResumeAttempt: nextAttempt,
          poolRecovery: latestTurn.poolRecovery,
        },
      );
      this.persistState(agent.id, {
        rootTurnId: freshCheck.rootTurnId,
        trigger: freshCheck.trigger,
        tier: resolvedTier,
        status: "resumed",
        attempt: nextAttempt,
        maxAttempts: freshCheck.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: this.now(),
        reason: admitted.admitted ? null : "already_admitted",
        ...(freshCheck.toolNames.length > 0 ? { toolNames: freshCheck.toolNames } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.persistState(agent.id, {
        rootTurnId: freshCheck.rootTurnId,
        trigger: freshCheck.trigger,
        tier: resolvedTier,
        status: "skipped",
        attempt: freshCheck.priorAttempts,
        maxAttempts: freshCheck.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: this.now(),
        reason: msg,
        ...(freshCheck.toolNames.length > 0 ? { toolNames: freshCheck.toolNames } : {}),
      });
      this.notifySkippedOrExhausted(agent, msg, false);
    }
  }

  private handleAutoResumeTurnFailed(agentId: string, turn: Turn, cfg: AutoResumeSettings): void {
    const agent = this.repo.agent(agentId);
    if (!agent || agent.archived) return;
    const rootTurnId = turn.autoResumeOfTurnId ?? turn.id;
    const attempt = turn.autoResumeAttempt ?? 1;
    const turnItems = this.repo.itemsForTurns(agentId, [turn.id], false);
    const errItem = [...turnItems].reverse().find((i) => i.kind === "error");
    const errCode = errItem?.code ?? "start_failed";
    const now = this.now();

    // Optional carried-context fallback when native session expired.
    if (errCode === "session_expired" && cfg.allowExpiredContextCarry && attempt < cfg.maxAttempts) {
      if (this.runtime.prepareExpiredSessionCarry(agentId)) {
        this.evaluateAndScheduleAgent(agentId, "host_restart", { useBackoff: true, backoffIndex: 0 });
        return;
      }
    }

    // Permanent errors must not retry in a tight loop.
    if (
      errCode === "auth_required" ||
      errCode === "billing_required" ||
      errCode === "session_expired" ||
      errCode === "context_overflow" ||
      errCode === "model_unavailable" ||
      errCode === "content_filtered" ||
      errCode === "invalid_request" ||
      errCode === "unsupported" ||
      errCode === "library_configuration"
    ) {
      this.persistState(agentId, {
        rootTurnId,
        trigger: agent.autoResumeState?.trigger ?? "transport_lost",
        tier: agent.autoResumeState?.tier ?? "clean_interrupted",
        status: "skipped",
        attempt,
        maxAttempts: cfg.maxAttempts,
        scheduledAt: now,
        runAt: null,
        updatedAt: now,
        reason: errCode,
      });
      this.notifySkippedOrExhausted(agent, errCode, false);
      return;
    }

    // Transient transport/startup/network failure: retry with backoff while under attempt budget.
    if (
      cfg.onLiveDisconnect &&
      attempt < cfg.maxAttempts &&
      (errCode === "transport_lost" ||
        errCode === "start_failed" ||
        errCode === "network_error" ||
        errCode === "overloaded")
    ) {
      const nextBackoffIdx = Math.min(attempt, this.liveBackoffMs.length - 1);
      const delay = this.liveBackoffMs[nextBackoffIdx] ?? cfg.graceDelayMs;
      const runAt = now + delay;
      const entry: ScheduledEntry = {
        agentId,
        rootTurnId,
        trigger: "transport_lost",
        tier: agent.autoResumeState?.tier ?? "clean_interrupted",
        toolNames: agent.autoResumeState?.toolNames ?? [],
        attempt,
        maxAttempts: cfg.maxAttempts,
        backoffIndex: nextBackoffIdx,
        runAt,
        timer: null,
      };
      this.scheduled.set(agentId, entry);
      this.persistState(agentId, {
        rootTurnId,
        trigger: entry.trigger,
        tier: entry.tier,
        status: "scheduled",
        attempt,
        maxAttempts: cfg.maxAttempts,
        scheduledAt: now,
        runAt,
        updatedAt: now,
        reason: `retry_after_${errCode}`,
        ...(entry.toolNames.length > 0 ? { toolNames: entry.toolNames } : {}),
      });
      this.armEntryTimer(entry);
      return;
    }

    this.persistState(agentId, {
      rootTurnId,
      trigger: agent.autoResumeState?.trigger ?? "transport_lost",
      tier: agent.autoResumeState?.tier ?? "clean_interrupted",
      status: "exhausted",
      attempt,
      maxAttempts: cfg.maxAttempts,
      scheduledAt: now,
      runAt: null,
      updatedAt: now,
      reason: errItem?.message ?? turn.message ?? errCode,
    });
    this.notifySkippedOrExhausted(agent, errCode, true);
  }

  // ── Helpers ──

  private startClockDriftMonitor(): void {
    if (this.clockDriftTimer || this.clockDriftCheckMs <= 0 || this.closed) return;
    this.lastClockTickAt = this.now();
    this.clockDriftTimer = setInterval(() => {
      if (this.closed) return;
      const current = this.now();
      const elapsed = current - this.lastClockTickAt;
      this.lastClockTickAt = current;
      if (elapsed - this.clockDriftCheckMs > this.clockDriftThresholdMs) {
        try {
          this.onPowerResume("clock_drift");
        } catch (err) {
          console.error("[auto-resume] power resume handler failed:", err);
        }
      }
    }, this.clockDriftCheckMs);
    this.clockDriftTimer.unref?.();
  }

  private persistState(agentId: string, state: AutoResumeState): void {
    try {
      this.runtime.setAutoResumeState(agentId, state);
    } catch {
      // ignore if db is closing
    }
  }

  private notifySkippedOrExhausted(agent: Agent, reason: string, exhausted: boolean): void {
    try {
      this.notifications.record({
        kind: exhausted ? "agent.failed" : "agent.approval",
        priority: exhausted ? "urgent" : "normal",
        title: agent.title || "Ramulus",
        body: exhausted ? `Auto-resume stopped (${reason})` : `Auto-resume paused (${reason})`,
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        deepLink: `ramulus://agent/${encodeURIComponent(this.hostId)}/${encodeURIComponent(agent.id)}`,
        groupKey: `auto-resume:${agent.id}:${exhausted ? "exhausted" : "skipped"}`,
      });
    } catch {
      // non-fatal notification recording error
    }
  }
}
