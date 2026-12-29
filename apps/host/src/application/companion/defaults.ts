// Host-level Companion defaults, 3-tier executor/model/effort inheritance, and quiet-hours evaluation.
import {
  type CompanionInstanceConfig,
  type CompanionTurnRole,
  companionExecutorSettings,
  createDefaultHostCompanionDefaults,
  type ExecutorId,
  effectivePermissionMode,
  type HostCompanionDefaults,
  type HostCompanionDefaultsPatch,
  type ModelPreferences,
  type PermissionMode,
  patchCompanionRoleDefaults,
} from "@ramulus/core";
import type { Executors } from "../agents/executors.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";

export interface ResolvedCompanionExecution {
  executor: ExecutorId;
  model: string | null;
  effort: string | null;
  fast: boolean;
  permissionMode: PermissionMode;
}

export class CompanionDefaultsService {
  private readonly repo: Pick<CommandStore, "companionDefaults" | "saveCompanionDefaults" | "write">;
  private readonly hostId: string;
  private readonly now: () => number;

  constructor(options: {
    repo: Pick<CommandStore, "companionDefaults" | "saveCompanionDefaults" | "write">;
    hostId: string;
    now?: () => number;
  }) {
    this.repo = options.repo;
    this.hostId = options.hostId;
    this.now = options.now ?? Date.now;
  }

  get(): HostCompanionDefaults {
    return this.repo.companionDefaults() ?? createDefaultHostCompanionDefaults(this.hostId, 0);
  }

  ensureInitialized(permissionMode: PermissionMode = "full"): HostCompanionDefaults {
    const existing = this.repo.companionDefaults();
    if (existing) return existing;
    const defaults = { ...createDefaultHostCompanionDefaults(this.hostId, this.now()), permissionMode };
    this.repo.saveCompanionDefaults(defaults);
    return defaults;
  }

  update(patch: HostCompanionDefaultsPatch): HostCompanionDefaults {
    const current = this.get();
    const next: HostCompanionDefaults = {
      ...current,
      ...patchCompanionRoleDefaults(current, patch),
      ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
      ...(patch.defaultWorkspacePolicy !== undefined ? { defaultWorkspacePolicy: patch.defaultWorkspacePolicy } : {}),
      quietHours: patch.quietHours
        ? {
            enabled: patch.quietHours.enabled ?? current.quietHours.enabled,
            start: patch.quietHours.start ?? current.quietHours.start,
            end: patch.quietHours.end ?? current.quietHours.end,
            timeZone: patch.quietHours.timeZone ?? current.quietHours.timeZone,
          }
        : current.quietHours,
      ...(patch.defaultPace !== undefined ? { defaultPace: patch.defaultPace } : {}),
      ...(patch.maxConcurrentWorkersPerCompanion !== undefined
        ? { maxConcurrentWorkersPerCompanion: patch.maxConcurrentWorkersPerCompanion }
        : {}),
      ...(patch.maxHostCompanionSlots !== undefined ? { maxHostCompanionSlots: patch.maxHostCompanionSlots } : {}),
      ...(patch.reservedForegroundSlots !== undefined
        ? { reservedForegroundSlots: patch.reservedForegroundSlots }
        : {}),
      ...(patch.idleCloseMs !== undefined ? { idleCloseMs: patch.idleCloseMs } : {}),
      ...(patch.allowCrossHostDelegation !== undefined
        ? { allowCrossHostDelegation: patch.allowCrossHostDelegation }
        : {}),
      ...(patch.allowRelayWebhooks !== undefined ? { allowRelayWebhooks: patch.allowRelayWebhooks } : {}),
      ...(patch.autoMemoryExtract !== undefined ? { autoMemoryExtract: patch.autoMemoryExtract } : {}),
      ...(patch.autoMemoryEveryNTurns !== undefined ? { autoMemoryEveryNTurns: patch.autoMemoryEveryNTurns } : {}),
      voice: patch.voice
        ? {
            sttEnabled: patch.voice.sttEnabled ?? current.voice.sttEnabled,
            ttsEnabled: patch.voice.ttsEnabled ?? current.voice.ttsEnabled,
            autoReadReplies: patch.voice.autoReadReplies ?? current.voice.autoReadReplies,
            defaultVoiceId:
              patch.voice.defaultVoiceId !== undefined ? patch.voice.defaultVoiceId : current.voice.defaultVoiceId,
          }
        : current.voice,
      ...(patch.libraryBindings !== undefined ? { libraryBindings: [...patch.libraryBindings] } : {}),
      updatedAt: this.now(),
    };

    if (next.reservedForegroundSlots > next.maxHostCompanionSlots) {
      throw new CommandError("invalid", "reservedForegroundSlots cannot exceed maxHostCompanionSlots");
    }

    this.repo.write(() => {
      this.repo.saveCompanionDefaults(next);
    });
    return next;
  }
}

/**
 * Resolves 3-tier execution config:
 * `HostCompanionDefaults (main/worker)` -> `CompanionInstanceConfig.mainExec` -> `CompanionInstanceConfig.workerExec` (+ optional explicit override).
 */
export function resolveCompanionExecution(input: {
  defaults: HostCompanionDefaults;
  companion: CompanionInstanceConfig;
  role: CompanionTurnRole;
  executors: Pick<Executors, "list" | "info">;
  preferences?: ModelPreferences | null;
  override?: {
    executor?: ExecutorId | null;
    model?: string | null;
    effort?: string | null;
  };
}): ResolvedCompanionExecution {
  const { defaults, companion, role, executors, override } = input;

  const resolved = companionExecutorSettings(defaults, companion, role, {
    executors: executors.list(),
    preferences: input.preferences ?? null,
    ...(override ? { override } : {}),
  });
  const finalExecutor = resolved.executor ?? "codex";
  const requestedPermissionMode = companion.permissionMode ?? defaults.permissionMode;
  const executorInfo = executors.info(finalExecutor);
  const permissionMode = executorInfo
    ? effectivePermissionMode(executorInfo.capabilities, requestedPermissionMode)
    : requestedPermissionMode;

  return {
    executor: finalExecutor,
    model: resolved.model,
    effort: resolved.effort,
    fast: resolved.fast,
    permissionMode,
  };
}

export { companionQuietMode } from "@ramulus/companion";
