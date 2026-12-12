// Host-level Pet defaults, 3-tier executor/model/effort inheritance, and quiet-hours evaluation.
import {
  createDefaultHostPetDefaults,
  defaultPetExecutor,
  type ExecutorId,
  type HostPetDefaults,
  type HostPetDefaultsPatch,
  type PermissionMode,
  type PetInstanceConfig,
  type PetTurnRole,
  petExecutorSettings,
} from "@ramulus/core";
import type { Executors } from "../agents/executors.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";

export interface ResolvedPetExecution {
  executor: ExecutorId;
  model: string | null;
  effort: string | null;
  fast: boolean;
  permissionMode: PermissionMode;
}

export class PetDefaultsService {
  private readonly repo: Pick<CommandStore, "petDefaults" | "savePetDefaults" | "write">;
  private readonly hostId: string;
  private readonly now: () => number;

  constructor(options: {
    repo: Pick<CommandStore, "petDefaults" | "savePetDefaults" | "write">;
    hostId: string;
    now?: () => number;
  }) {
    this.repo = options.repo;
    this.hostId = options.hostId;
    this.now = options.now ?? Date.now;
  }

  get(): HostPetDefaults {
    return this.repo.petDefaults() ?? createDefaultHostPetDefaults(this.hostId, 0);
  }

  ensureInitialized(): HostPetDefaults {
    const existing = this.repo.petDefaults();
    if (existing) return existing;
    const defaults = createDefaultHostPetDefaults(this.hostId, this.now());
    this.repo.savePetDefaults(defaults);
    return defaults;
  }

  update(patch: HostPetDefaultsPatch): HostPetDefaults {
    const current = this.get();
    const next: HostPetDefaults = {
      ...current,
      ...(patch.mainExecutor !== undefined ? { mainExecutor: patch.mainExecutor } : {}),
      ...(patch.mainModel !== undefined ? { mainModel: patch.mainModel } : {}),
      ...(patch.mainEffort !== undefined ? { mainEffort: patch.mainEffort } : {}),
      ...(patch.workerExecutor !== undefined ? { workerExecutor: patch.workerExecutor } : {}),
      ...(patch.workerModel !== undefined ? { workerModel: patch.workerModel } : {}),
      ...(patch.workerEffort !== undefined ? { workerEffort: patch.workerEffort } : {}),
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
      ...(patch.maxConcurrentWorkersPerPet !== undefined
        ? { maxConcurrentWorkersPerPet: patch.maxConcurrentWorkersPerPet }
        : {}),
      ...(patch.maxHostPetSlots !== undefined ? { maxHostPetSlots: patch.maxHostPetSlots } : {}),
      ...(patch.reservedForegroundSlots !== undefined
        ? { reservedForegroundSlots: patch.reservedForegroundSlots }
        : {}),
      ...(patch.idleCloseMs !== undefined ? { idleCloseMs: patch.idleCloseMs } : {}),
      ...(patch.allowCrossHostDelegation !== undefined
        ? { allowCrossHostDelegation: patch.allowCrossHostDelegation }
        : {}),
      ...(patch.allowRelayWebhooks !== undefined ? { allowRelayWebhooks: patch.allowRelayWebhooks } : {}),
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

    if (next.reservedForegroundSlots > next.maxHostPetSlots) {
      throw new CommandError("invalid", "reservedForegroundSlots cannot exceed maxHostPetSlots");
    }

    this.repo.write(() => {
      this.repo.savePetDefaults(next);
    });
    return next;
  }
}

/**
 * Resolves 3-tier execution config:
 * `HostPetDefaults (main/worker)` -> `PetInstanceConfig.mainExec` -> `PetInstanceConfig.workerExec` (+ optional explicit override).
 */
export function resolvePetExecution(input: {
  defaults: HostPetDefaults;
  pet: PetInstanceConfig;
  role: PetTurnRole;
  executors: Pick<Executors, "list" | "info">;
  override?: {
    executor?: ExecutorId | null;
    model?: string | null;
    effort?: string | null;
  };
}): ResolvedPetExecution {
  const { defaults, pet, role, executors, override } = input;

  const resolved = petExecutorSettings(defaults, pet, role);

  // Explicit per-call override (e.g., pet.worker.start)
  if (override) {
    const execChanged =
      override.executor !== undefined && override.executor !== null && override.executor !== resolved.executor;
    if (override.executor !== undefined && override.executor !== null) {
      resolved.executor = override.executor;
      if (execChanged) {
        resolved.model = override.model ?? null;
        resolved.effort = override.effort ?? null;
      }
    }
    if (override.model !== undefined && override.model !== null) resolved.model = override.model;
    if (override.effort !== undefined && override.effort !== null) resolved.effort = override.effort;
  }

  // Ignore stale disconnected built-in executor settings and fall back to the first external executor.
  const effectiveExecutor =
    resolved.executor && (resolved.executor !== "ramulus" || executors.info("ramulus")) ? resolved.executor : null;
  const finalExecutor = effectiveExecutor ?? defaultPetExecutor(executors.list())?.id ?? "codex";

  return {
    executor: finalExecutor,
    model: resolved.model,
    effort: resolved.effort,
    fast: resolved.fast,
    permissionMode: pet.permissionMode ?? defaults.permissionMode,
  };
}

function parseHhMm(value: string): number {
  const [hStr, mStr] = value.split(":");
  const h = Number.parseInt(hStr ?? "0", 10);
  const m = Number.parseInt(mStr ?? "0", 10);
  return (
    Math.max(0, Math.min(23, Number.isFinite(h) ? h : 0)) * 60 + Math.max(0, Math.min(59, Number.isFinite(m) ? m : 0))
  );
}

function minutesOfDayInZone(nowMs: number, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(new Date(nowMs));
    const hourRaw = Number.parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
    const minuteRaw = Number.parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
    const hour = hourRaw === 24 ? 0 : hourRaw;
    return hour * 60 + minuteRaw;
  } catch {
    const d = new Date(nowMs);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
}

export function isPetInQuietHours(defaults: HostPetDefaults, pet: PetInstanceConfig, nowMs = Date.now()): boolean {
  if (pet.quiet) return true;
  if (pet.quietHoursOverride === "off") return false;
  if (pet.quietHoursOverride === "on") return true;
  if (!defaults.quietHours.enabled) return false;
  const current = minutesOfDayInZone(nowMs, defaults.quietHours.timeZone);
  const start = parseHhMm(defaults.quietHours.start);
  const end = parseHhMm(defaults.quietHours.end);
  if (start === end) return false;
  if (start < end) {
    return current >= start && current < end;
  }
  return current >= start || current < end;
}
