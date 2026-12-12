// Multi-Pet registry: first-run Default Pet bootstrap, CRUD, Default Pet transfer/succession,
// safe delete (allowing 0 Pets across restarts), open custom directory bind/unbind with collision guards,
// workspace_unavailable protection, workspace grants, library bindings, and PetNotificationRule persistence.
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  type CommandOf,
  createDefaultPetInstanceConfig,
  type HostPetDefaults,
  type PetInstanceConfig,
  type PetNotificationRule,
  type PetSummary,
} from "@ramulus/core";
import {
  getPetAccessory,
  getPetColorway,
  getPetSpecies,
  sanitizePetSlug,
  validatePetDirectoryCandidate,
} from "@ramulus/pet";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { PetDefaultsService } from "./defaults.ts";
import { type PetWorkspaceSyncService, petStateDir } from "./workspace-sync.ts";

function canonicalizeConstraintPath(raw: string): string {
  const abs = resolve(raw);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Resolves a candidate directory path through existing ancestor symlinks without requiring
 * the leaf directory to exist yet when `initializeIfMissing` is true.
 */
function canonicalizeTargetDirectory(rawPath: string, initializeIfMissing: boolean): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new CommandError("invalid_path", "Directory path cannot be empty");
  }
  const abs = resolve(trimmed);
  if (existsSync(abs)) {
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      throw new CommandError("workspace_unavailable", `Directory path is inaccessible: ${abs}`);
    }
    if (!statSync(real).isDirectory()) {
      throw new CommandError("invalid_path", `Target path is not a directory: ${abs}`);
    }
    return real;
  }
  if (!initializeIfMissing) {
    throw new CommandError("workspace_unavailable", `Target directory does not exist: ${abs}`);
  }
  const missingSegments: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    const base = cursor.slice(parent === "/" ? 1 : parent.length + 1);
    if (base) missingSegments.unshift(base);
    cursor = parent;
  }
  let baseReal = cursor;
  try {
    baseReal = realpathSync(cursor);
    if (!statSync(baseReal).isDirectory()) {
      throw new CommandError("invalid_path", `Parent path is not a directory: ${cursor}`);
    }
  } catch (err) {
    if (err instanceof CommandError) throw err;
    throw new CommandError("workspace_unavailable", `Parent directory is unavailable: ${cursor}`);
  }
  return missingSegments.length > 0 ? join(baseReal, ...missingSegments) : baseReal;
}

const PET_BOOTSTRAPPED_KV_KEY = "pet.bootstrapped";

export interface PetLifecycleCallbacks {
  onPetSessionInvalidate?: (petId: string, reason: string) => void;
  onPetTeardown?: (petId: string) => void;
}

export class PetRegistryService {
  private readonly repo: CommandStore;
  private readonly defaults: PetDefaultsService;
  private readonly sync: PetWorkspaceSyncService;
  private readonly hostId: string;
  private readonly dataEpoch: string;
  private readonly dataDir: string;
  private readonly petsDir: string;
  private readonly now: () => number;
  private callbacks: PetLifecycleCallbacks = {};

  constructor(options: {
    repo: CommandStore;
    defaults: PetDefaultsService;
    sync: PetWorkspaceSyncService;
    hostId: string;
    dataEpoch: string;
    dataDir: string;
    petsDir: string;
    now?: () => number;
  }) {
    this.repo = options.repo;
    this.defaults = options.defaults;
    this.sync = options.sync;
    this.hostId = options.hostId;
    this.dataEpoch = options.dataEpoch;
    this.dataDir = options.dataDir;
    this.petsDir = options.petsDir;
    this.now = options.now ?? Date.now;
  }

  attachLifecycleCallbacks(callbacks: PetLifecycleCallbacks): void {
    this.callbacks = callbacks;
  }

  private validateDirectoryCandidate(canonicalPath: string, excludePetId?: string): void {
    const otherPetPaths = this.repo
      .pets()
      .filter((p) => p.petId !== excludePetId)
      .map((p) => canonicalizeConstraintPath(p.workspacePath));
    const workspacePaths = this.repo.workspaces().map((w) => canonicalizeConstraintPath(w.path));
    const dataDir = canonicalizeConstraintPath(this.dataDir);
    const homeDir = canonicalizeConstraintPath(homedir());
    const caseInsensitive = process.platform === "darwin" || process.platform === "win32";

    const res = validatePetDirectoryCandidate(canonicalPath, {
      otherPetPaths,
      workspacePaths,
      dataDir,
      homeDir,
      caseInsensitive,
    });
    if (!res.ok) {
      throw new CommandError(res.code, res.reason);
    }
  }

  private nextAvailableSlug(baseInput: string): string {
    const base = sanitizePetSlug(baseInput, "pet");
    if (!this.repo.petBySlug(base)) return base;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base.slice(0, Math.max(1, 64 - String(i).length - 1))}-${i}`;
      if (!this.repo.petBySlug(candidate)) return candidate;
    }
    return `${base.slice(0, 48)}-${newId("s").slice(2, 10)}`;
  }

  private pickNextPrimaryPet(excludePetId?: string): PetInstanceConfig | null {
    const candidates = this.repo.pets().filter((p) => p.petId !== excludePetId && p.status !== "archived");
    return candidates.find((p) => p.pinned) ?? candidates[0] ?? null;
  }

  /**
   * Auto-bootstraps HostPetDefaults and the initial Default Pet (`slug: "ramulus"`)
   * once on a brand-new Host. Once bootstrapped (or after all Pets are deleted),
   * restarts preserve a 0-Pet state instead of recreating Pets.
   */
  bootstrapPrimaryPet(): PetInstanceConfig | null {
    const existingPets = this.repo.pets();
    const ts = this.now();

    if (existingPets.length > 0) {
      const existingPrimary = this.repo.primaryPet();
      this.repo.write(() => {
        this.defaults.ensureInitialized();
        this.repo.setKv?.(PET_BOOTSTRAPPED_KV_KEY, true, ts);
      });
      if (existingPrimary && existingPrimary.status !== "archived") {
        return existingPrimary;
      }

      const nextPrimary = this.pickNextPrimaryPet();
      this.repo.write(() => {
        if (existingPrimary && existingPrimary.status === "archived") {
          this.repo.savePet({ ...existingPrimary, isPrimary: false, updatedAt: ts }, { emit: false });
        }
        if (nextPrimary) {
          this.repo.savePet({ ...nextPrimary, isPrimary: true, updatedAt: ts }, { emit: false });
        }
      });
      return nextPrimary ? { ...nextPrimary, isPrimary: true, updatedAt: ts } : null;
    }

    const alreadyBootstrapped = Boolean(this.repo.getKv?.(PET_BOOTSTRAPPED_KV_KEY)) || this.repo.petDefaults() !== null;
    if (alreadyBootstrapped) {
      if (!this.repo.getKv?.(PET_BOOTSTRAPPED_KV_KEY)) {
        this.repo.write(() => {
          this.repo.setKv?.(PET_BOOTSTRAPPED_KV_KEY, true, ts);
        });
      }
      return null;
    }

    const defaults = this.repo.write(() => this.defaults.ensureInitialized());
    const managedDir = resolve(this.petsDir, "ramulus");
    let canonicalDir = managedDir;
    let status: PetInstanceConfig["status"] = "active";
    let unavailableReason: string | null = null;
    try {
      mkdirSync(managedDir, { recursive: true });
      canonicalDir = realpathSync(managedDir);
    } catch (err) {
      status = "workspace_unavailable";
      unavailableReason = `Default Pet directory unavailable: ${err instanceof Error ? err.message : String(err)}`;
    }

    let pet = createDefaultPetInstanceConfig({
      petId: newId("pet"),
      hostId: this.hostId,
      dataEpoch: this.dataEpoch,
      workspacePath: canonicalDir,
      slug: "ramulus",
      isPrimary: true,
      pinned: true,
      configured: false,
      isCustomDirectory: false,
      now: ts,
    });
    pet = {
      ...pet,
      status,
      workspaceUnavailableReason: unavailableReason,
    };

    if (status === "active") {
      try {
        const synced = this.sync.syncWorkspace(pet, defaults);
        pet = { ...pet, workspaceRevision: synced.workspaceRevision };
      } catch (err) {
        pet = {
          ...pet,
          status: "workspace_unavailable",
          workspaceUnavailableReason: err instanceof Error ? err.message : String(err),
        };
      }
    }

    this.repo.write(() => {
      this.repo.savePet(pet, { emit: false });
      this.repo.setKv?.(PET_BOOTSTRAPPED_KV_KEY, true, ts);
    });
    try {
      this.sync.writeManifest(pet);
    } catch {
      // Best-effort manifest write on boot
    }
    return pet;
  }

  getDefaults(): HostPetDefaults {
    return this.defaults.get();
  }

  listSummaries(): PetSummary[] {
    return this.repo.petSummaries();
  }

  getPet(petId: string): PetInstanceConfig | null {
    return this.repo.pet(petId);
  }

  requirePet(petId: string): PetInstanceConfig {
    const pet = this.repo.pet(petId);
    if (!pet) throw new CommandError("not_found", `Pet not found: ${petId}`);
    return pet;
  }

  /**
   * Probes whether `<petDir>` is currently accessible on disk, updating `workspace_unavailable`
   * status if a custom external drive / directory disappeared or came back online.
   */
  checkAvailability(petId: string, opts: { throwIfUnavailable?: boolean } = {}): PetInstanceConfig {
    const pet = this.requirePet(petId);
    if (pet.status === "archived") {
      if (opts.throwIfUnavailable) throw new CommandError("archived", "Pet is archived");
      return pet;
    }

    let available = false;
    let reason: string | null = null;
    try {
      if (existsSync(pet.workspacePath) && statSync(pet.workspacePath).isDirectory()) {
        available = true;
      } else {
        reason = "Pet directory is missing or unmounted";
      }
    } catch (err) {
      reason = err instanceof Error ? err.message : "Pet directory is unavailable";
    }

    if (!available) {
      if (pet.status !== "workspace_unavailable" || pet.workspaceUnavailableReason !== reason) {
        const updated: PetInstanceConfig = {
          ...pet,
          status: "workspace_unavailable",
          workspaceUnavailableReason: reason,
          nativeSessionState: "dormant",
          updatedAt: this.now(),
        };
        this.repo.write(() => this.repo.savePet(updated));
        this.callbacks.onPetSessionInvalidate?.(pet.petId, "workspace_unavailable");
        if (opts.throwIfUnavailable) {
          throw new CommandError("workspace_unavailable", reason ?? "Pet workspace is unavailable");
        }
        return updated;
      }
      if (opts.throwIfUnavailable) {
        throw new CommandError(
          "workspace_unavailable",
          pet.workspaceUnavailableReason ?? "Pet workspace is unavailable",
        );
      }
      return pet;
    }

    if (pet.status === "workspace_unavailable") {
      const restored: PetInstanceConfig = {
        ...pet,
        status: "active",
        workspaceUnavailableReason: null,
        updatedAt: this.now(),
      };
      this.repo.write(() => this.repo.savePet(restored));
      return restored;
    }

    return pet;
  }

  createPet(cmd: CommandOf<"pet.create">): { petId: string; slug: string; workspacePath: string } {
    const defaults = this.defaults.get();
    const activeCount = this.repo.pets().filter((p) => p.status !== "archived").length;
    if (activeCount >= defaults.maxHostPetSlots) {
      throw new CommandError(
        "slot_limit",
        `Host Pet slot limit reached (${defaults.maxHostPetSlots}); archive or delete an unused Pet first`,
      );
    }

    let slug: string;
    if (cmd.slug) {
      if (this.repo.petBySlug(cmd.slug)) {
        throw new CommandError("conflict", `Pet slug "${cmd.slug}" is already in use`);
      }
      slug = cmd.slug;
    } else {
      slug = this.nextAvailableSlug(cmd.name);
    }

    const customWorkspacePath = cmd.workspacePath?.trim();
    const isCustomDirectory = Boolean(customWorkspacePath);
    const rawTargetDir = customWorkspacePath || resolve(this.petsDir, slug);
    const canonicalPath = canonicalizeTargetDirectory(rawTargetDir, true);
    this.validateDirectoryCandidate(canonicalPath);

    const ts = this.now();
    const petId = newId("pet");
    const hasActivePrimary = this.repo.pets().some((p) => p.isPrimary && p.status !== "archived");
    const shouldBePrimary = cmd.isPrimary === true || !hasActivePrimary;
    const base = createDefaultPetInstanceConfig({
      petId,
      hostId: this.hostId,
      dataEpoch: this.dataEpoch,
      workspacePath: canonicalPath,
      slug,
      isPrimary: shouldBePrimary,
      pinned: cmd.pinned ?? false,
      configured: true,
      isCustomDirectory,
      now: ts,
    });

    const species = getPetSpecies(cmd.appearance?.speciesId ?? base.appearance.speciesId);
    const colorway = getPetColorway(species.id, cmd.appearance?.colorwayId ?? species.defaultColorwayId);
    const accessory = getPetAccessory(cmd.appearance?.accessoryId ?? base.appearance.accessoryId);

    let next: PetInstanceConfig = {
      ...base,
      appearance: {
        speciesId: species.id,
        colorwayId: colorway.id,
        accessoryId: accessory.id,
        ...(cmd.appearance?.accessoryIds !== undefined ? { accessoryIds: cmd.appearance.accessoryIds } : {}),
        customCoatColor: cmd.appearance?.customCoatColor ?? null,
        ...(cmd.appearance?.customAccentColor !== undefined
          ? { customAccentColor: cmd.appearance.customAccentColor }
          : {}),
        ...(cmd.appearance?.customEyeColor !== undefined ? { customEyeColor: cmd.appearance.customEyeColor } : {}),
        ...(cmd.appearance?.eyeStyle !== undefined ? { eyeStyle: cmd.appearance.eyeStyle } : {}),
        ...(cmd.appearance?.motionStyle !== undefined ? { motionStyle: cmd.appearance.motionStyle } : {}),
        ...(cmd.appearance?.customAvatar !== undefined ? { customAvatar: cmd.appearance.customAvatar } : {}),
        customImage: cmd.appearance?.customImage ?? null,
        customImageKind: cmd.appearance?.customImageKind ?? null,
        ...(cmd.appearance?.backdropPreset !== undefined ? { backdropPreset: cmd.appearance.backdropPreset } : {}),
      },
      persona: {
        name: cmd.name.trim(),
        tone: cmd.persona?.tone ?? base.persona.tone,
        greeting: cmd.persona?.greeting ?? base.persona.greeting,
        rules: cmd.persona?.rules ? [...cmd.persona.rules] : base.persona.rules,
      },
      mainExec: cmd.mainExec
        ? {
            mode: cmd.mainExec.mode ?? base.mainExec.mode,
            executor: cmd.mainExec.executor !== undefined ? cmd.mainExec.executor : base.mainExec.executor,
            model: cmd.mainExec.model !== undefined ? cmd.mainExec.model : base.mainExec.model,
            effort: cmd.mainExec.effort !== undefined ? cmd.mainExec.effort : base.mainExec.effort,
            ...(cmd.mainExec.fast !== undefined ? { fast: cmd.mainExec.fast } : {}),
          }
        : base.mainExec,
      workerExec: cmd.workerExec
        ? {
            mode: cmd.workerExec.mode ?? base.workerExec.mode,
            executor: cmd.workerExec.executor !== undefined ? cmd.workerExec.executor : base.workerExec.executor,
            model: cmd.workerExec.model !== undefined ? cmd.workerExec.model : base.workerExec.model,
            effort: cmd.workerExec.effort !== undefined ? cmd.workerExec.effort : base.workerExec.effort,
            ...(cmd.workerExec.fast !== undefined ? { fast: cmd.workerExec.fast } : {}),
          }
        : base.workerExec,
      permissionMode: cmd.permissionMode ?? null,
      quiet: cmd.quiet ?? false,
      paceOverride: cmd.paceOverride ?? null,
      quietHoursOverride: cmd.quietHoursOverride ?? "inherit",
      workspaceGrants: cmd.workspaceGrants ? [...cmd.workspaceGrants] : [],
      libraryBindings: cmd.libraryBindings ? [...cmd.libraryBindings] : [],
      computerScope: cmd.computerScope ?? null,
    };

    const synced = this.sync.syncWorkspace(next, defaults, { initializeIfMissing: true });
    next = { ...next, workspaceRevision: synced.workspaceRevision };

    this.repo.write(() => {
      if (next.isPrimary) {
        for (const existing of this.repo.pets()) {
          if (existing.isPrimary) {
            this.repo.savePet({ ...existing, isPrimary: false, updatedAt: ts });
          }
        }
      }
      this.repo.savePet(next);
      this.repo.setKv?.(PET_BOOTSTRAPPED_KV_KEY, true, ts);
    });
    this.sync.writeManifest(next);
    return { petId: next.petId, slug: next.slug, workspacePath: next.workspacePath };
  }

  configurePet(cmd: CommandOf<"pet.configure">): { petId: string; workspaceRevision: string | null } {
    const current = this.requirePet(cmd.petId);
    const patch = cmd.patch;
    const defaults = this.defaults.get();

    const nextSpecies = getPetSpecies(patch.appearance?.speciesId ?? current.appearance.speciesId);
    const nextColorway = getPetColorway(nextSpecies.id, patch.appearance?.colorwayId ?? current.appearance.colorwayId);
    const nextAccessory = getPetAccessory(patch.appearance?.accessoryId ?? current.appearance.accessoryId);

    const nextAppearance = {
      speciesId: nextSpecies.id,
      colorwayId: nextColorway.id,
      accessoryId: nextAccessory.id,
      ...(patch.appearance?.accessoryIds !== undefined
        ? { accessoryIds: patch.appearance.accessoryIds }
        : current.appearance.accessoryIds !== undefined
          ? { accessoryIds: current.appearance.accessoryIds }
          : {}),
      customCoatColor:
        patch.appearance?.customCoatColor !== undefined
          ? patch.appearance.customCoatColor
          : current.appearance.customCoatColor,
      ...(patch.appearance?.customAccentColor !== undefined
        ? { customAccentColor: patch.appearance.customAccentColor }
        : current.appearance.customAccentColor !== undefined
          ? { customAccentColor: current.appearance.customAccentColor }
          : {}),
      ...(patch.appearance?.customEyeColor !== undefined
        ? { customEyeColor: patch.appearance.customEyeColor }
        : current.appearance.customEyeColor !== undefined
          ? { customEyeColor: current.appearance.customEyeColor }
          : {}),
      ...(patch.appearance?.eyeStyle !== undefined
        ? { eyeStyle: patch.appearance.eyeStyle }
        : current.appearance.eyeStyle !== undefined
          ? { eyeStyle: current.appearance.eyeStyle }
          : {}),
      ...(patch.appearance?.motionStyle !== undefined
        ? { motionStyle: patch.appearance.motionStyle }
        : current.appearance.motionStyle !== undefined
          ? { motionStyle: current.appearance.motionStyle }
          : {}),
      ...(patch.appearance?.customAvatar !== undefined
        ? { customAvatar: patch.appearance.customAvatar }
        : current.appearance.customAvatar !== undefined
          ? { customAvatar: current.appearance.customAvatar }
          : {}),
      customImage:
        patch.appearance?.customImage !== undefined ? patch.appearance.customImage : current.appearance.customImage,
      customImageKind:
        patch.appearance?.customImageKind !== undefined
          ? patch.appearance.customImageKind
          : current.appearance.customImageKind,
      ...(patch.appearance?.backdropPreset !== undefined
        ? { backdropPreset: patch.appearance.backdropPreset }
        : current.appearance.backdropPreset !== undefined
          ? { backdropPreset: current.appearance.backdropPreset }
          : {}),
    };

    const nextPersona = {
      name: patch.persona?.name ?? current.persona.name,
      tone: patch.persona?.tone ?? current.persona.tone,
      greeting: patch.persona?.greeting ?? current.persona.greeting,
      rules: patch.persona?.rules ? [...patch.persona.rules] : current.persona.rules,
    };

    let next: PetInstanceConfig = {
      ...current,
      configured: patch.configured ?? true,
      pinned: patch.pinned !== undefined ? patch.pinned : (current.pinned ?? false),
      appearance: nextAppearance,
      persona: nextPersona,
      mainExec: patch.mainExec
        ? {
            mode: patch.mainExec.mode ?? current.mainExec.mode,
            executor: patch.mainExec.executor !== undefined ? patch.mainExec.executor : current.mainExec.executor,
            model: patch.mainExec.model !== undefined ? patch.mainExec.model : current.mainExec.model,
            effort: patch.mainExec.effort !== undefined ? patch.mainExec.effort : current.mainExec.effort,
            ...(patch.mainExec.fast !== undefined
              ? { fast: patch.mainExec.fast }
              : current.mainExec.fast !== undefined
                ? { fast: current.mainExec.fast }
                : {}),
          }
        : current.mainExec,
      workerExec: patch.workerExec
        ? {
            mode: patch.workerExec.mode ?? current.workerExec.mode,
            executor: patch.workerExec.executor !== undefined ? patch.workerExec.executor : current.workerExec.executor,
            model: patch.workerExec.model !== undefined ? patch.workerExec.model : current.workerExec.model,
            effort: patch.workerExec.effort !== undefined ? patch.workerExec.effort : current.workerExec.effort,
            ...(patch.workerExec.fast !== undefined
              ? { fast: patch.workerExec.fast }
              : current.workerExec.fast !== undefined
                ? { fast: current.workerExec.fast }
                : {}),
          }
        : current.workerExec,
      permissionMode: patch.permissionMode !== undefined ? patch.permissionMode : current.permissionMode,
      quiet: patch.quiet !== undefined ? patch.quiet : current.quiet,
      paceOverride: patch.paceOverride !== undefined ? patch.paceOverride : current.paceOverride,
      quietHoursOverride: patch.quietHoursOverride ?? current.quietHoursOverride,
      libraryBindings: patch.libraryBindings !== undefined ? [...patch.libraryBindings] : current.libraryBindings,
      computerScope: patch.computerScope !== undefined ? patch.computerScope : current.computerScope,
      ...(patch.voiceOverride
        ? {
            voiceOverride: {
              voiceId:
                patch.voiceOverride.voiceId !== undefined
                  ? patch.voiceOverride.voiceId
                  : (current.voiceOverride?.voiceId ?? null),
              autoRead: patch.voiceOverride.autoRead ?? current.voiceOverride?.autoRead ?? "inherit",
            },
          }
        : current.voiceOverride
          ? { voiceOverride: current.voiceOverride }
          : {}),
      updatedAt: this.now(),
    };

    if (existsSync(next.workspacePath)) {
      const synced = this.sync.syncWorkspace(next, defaults, {
        updateSoulFromPersona: Boolean(patch.persona),
      });
      next = {
        ...next,
        workspaceRevision: synced.workspaceRevision,
        ...(next.status === "workspace_unavailable"
          ? { status: "active" as const, workspaceUnavailableReason: null }
          : {}),
      };
    }

    this.repo.write(() => this.repo.savePet(next));
    this.sync.writeManifest(next);
    return { petId: next.petId, workspaceRevision: next.workspaceRevision };
  }

  setPrimaryPet(petId: string): { primaryPetId: string } {
    const target = this.requirePet(petId);
    if (target.status === "archived") {
      throw new CommandError("invalid_state", "Cannot set an archived Pet as Primary");
    }
    if (target.isPrimary) return { primaryPetId: target.petId };

    const ts = this.now();
    this.repo.write(() => {
      for (const existing of this.repo.pets()) {
        if (existing.petId !== target.petId && existing.isPrimary) {
          this.repo.savePet({ ...existing, isPrimary: false, updatedAt: ts });
        }
      }
      this.repo.savePet({ ...target, isPrimary: true, updatedAt: ts });
    });
    return { primaryPetId: target.petId };
  }

  markRead(petId: string, lastReadSeq: number): { petId: string; lastReadSeq: number; unreadCount: number } {
    const pet = this.requirePet(petId);
    const latestSeq = this.repo.petMessages(petId, { limit: 1 }).messages.at(-1)?.seq ?? 0;
    const requested = Math.max(0, Math.trunc(lastReadSeq));
    const bounded = requested === 0 ? latestSeq : Math.min(latestSeq, requested);
    const nextSeq = Math.max(pet.lastReadSeq ?? 0, bounded);
    if (nextSeq === (pet.lastReadSeq ?? 0)) {
      const summary = this.repo.petSummary(petId);
      return { petId, lastReadSeq: nextSeq, unreadCount: summary?.unreadCount ?? 0 };
    }
    const updated: PetInstanceConfig = {
      ...pet,
      lastReadSeq: nextSeq,
      updatedAt: pet.updatedAt,
    };
    this.repo.write(() => this.repo.savePet(updated));
    const summary = this.repo.petSummary(petId);
    return { petId, lastReadSeq: nextSeq, unreadCount: summary?.unreadCount ?? 0 };
  }

  resetSession(petId: string, reason?: string): { petId: string; reset: boolean } {
    const pet = this.requirePet(petId);
    this.callbacks.onPetSessionInvalidate?.(petId, reason ?? "user_reset");
    const updated: PetInstanceConfig = {
      ...pet,
      nativeRef: null,
      nativeSessionConfigHash: null,
      nativeSessionState: "dormant",
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.savePet(updated));
    return { petId, reset: true };
  }

  pausePet(petId: string): { petId: string; status: string } {
    const pet = this.requirePet(petId);
    if (pet.status === "archived") {
      throw new CommandError("invalid_state", "Cannot pause an archived Pet");
    }
    this.callbacks.onPetSessionInvalidate?.(petId, "paused");
    const next: PetInstanceConfig = {
      ...pet,
      status: "paused",
      nativeSessionState: "dormant",
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.savePet(next));
    return { petId, status: next.status };
  }

  resumePet(petId: string): { petId: string; status: string } {
    const pet = this.requirePet(petId);
    if (pet.status === "archived") {
      throw new CommandError("invalid_state", "Unarchive the Pet before resuming");
    }
    if (!existsSync(pet.workspacePath) || !statSync(pet.workspacePath).isDirectory()) {
      const unavailable: PetInstanceConfig = {
        ...pet,
        status: "workspace_unavailable",
        workspaceUnavailableReason: "Pet directory is missing or unmounted",
        updatedAt: this.now(),
      };
      this.repo.write(() => this.repo.savePet(unavailable));
      throw new CommandError("workspace_unavailable", "Pet directory is unavailable");
    }
    const next: PetInstanceConfig = {
      ...pet,
      status: "active",
      workspaceUnavailableReason: null,
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.savePet(next));
    return { petId, status: next.status };
  }

  archivePet(petId: string, archived: boolean): { petId: string; status: string; nextPrimaryPetId: string | null } {
    const pet = this.requirePet(petId);
    if (archived) {
      this.callbacks.onPetTeardown?.(petId);
    }
    const ts = this.now();
    const nextStatus: PetInstanceConfig["status"] = archived
      ? "archived"
      : existsSync(pet.workspacePath)
        ? "active"
        : "workspace_unavailable";

    let nextPrimaryPetId: string | null = null;
    this.repo.write(() => {
      const hasOtherActivePrimary = this.repo
        .pets()
        .some((p) => p.petId !== petId && p.isPrimary && p.status !== "archived");
      const next: PetInstanceConfig = {
        ...pet,
        status: nextStatus,
        isPrimary: archived ? false : pet.isPrimary || !hasOtherActivePrimary,
        nativeSessionState: archived ? "dormant" : pet.nativeSessionState,
        ...(archived ? { nativeRef: null, nativeSessionConfigHash: null } : {}),
        updatedAt: ts,
      };
      this.repo.savePet(next);
      if (archived && pet.isPrimary) {
        const successor = this.pickNextPrimaryPet(petId);
        if (successor) {
          this.repo.savePet({ ...successor, isPrimary: true, updatedAt: ts });
          nextPrimaryPetId = successor.petId;
        }
      } else if (!archived && next.isPrimary) {
        nextPrimaryPetId = next.petId;
      }
    });
    return { petId, status: nextStatus, nextPrimaryPetId };
  }

  deletePet(
    petId: string,
    deleteFiles: boolean,
    authorityId: string | null,
  ): { deletedPetId: string; deletedFiles: boolean; nextPrimaryPetId: string | null } {
    const pet = this.requirePet(petId);
    if (deleteFiles && authorityId !== null) {
      throw new CommandError("forbidden", "Deleting Pet workspace files requires the local operator");
    }

    // 1. Tear down live sessions / workers / tokens
    this.callbacks.onPetTeardown?.(petId);

    // 2-3. Cancel active delegations, delete SQLite rows (cascades child Pet tables + schedules/work_runs),
    // and auto-transfer Default Pet status to the next active Pet if any remains.
    const ts = this.now();
    let nextPrimaryPetId: string | null = null;
    this.repo.write(() => {
      for (const del of this.repo.petDelegations(petId)) {
        if (!["completed", "failed", "cancelled"].includes(del.status)) {
          this.repo.savePetDelegation({
            ...del,
            status: "cancelled",
            cancelRequested: true,
            version: del.version + 1,
            updatedAt: ts,
            endedAt: ts,
          });
        }
      }
      this.repo.deletePetDelegationsForPet(petId);
      this.repo.deletePet(petId);
      this.repo.setKv?.(PET_BOOTSTRAPPED_KV_KEY, true, ts);
      if (pet.isPrimary) {
        const successor = this.pickNextPrimaryPet(petId);
        if (successor) {
          this.repo.savePet({ ...successor, isPrimary: true, updatedAt: ts });
          nextPrimaryPetId = successor.petId;
        }
      }
    });

    // 4. Remove Host private state (<dataDir>/state/pets/<petId>/)
    this.sync.clearPetRuntimeCaches(petId);
    const stateRoot = petStateDir(this.dataDir, petId);
    if (existsSync(stateRoot)) {
      rmSync(stateRoot, { recursive: true, force: true });
    }

    // 5. Delete <petDir> ONLY when managed (!isCustomDirectory) and explicitly requested by local operator
    const shouldDeleteDir = !pet.isCustomDirectory && deleteFiles && authorityId === null;
    if (shouldDeleteDir && existsSync(pet.workspacePath)) {
      const managedRoot = canonicalizeConstraintPath(this.petsDir);
      const targetReal = canonicalizeConstraintPath(pet.workspacePath);
      if (targetReal.startsWith(`${managedRoot}${sep}`) && targetReal !== managedRoot) {
        rmSync(targetReal, { recursive: true, force: true });
      }
    }

    return { deletedPetId: petId, deletedFiles: shouldDeleteDir, nextPrimaryPetId };
  }

  bindDirectory(cmd: CommandOf<"pet.bindDirectory">): {
    petId: string;
    workspacePath: string;
    workspaceRevision: string | null;
  } {
    const pet = this.requirePet(cmd.petId);
    const canonicalPath = canonicalizeTargetDirectory(cmd.path, cmd.initializeIfMissing);
    this.validateDirectoryCandidate(canonicalPath, pet.petId);

    this.callbacks.onPetSessionInvalidate?.(pet.petId, "directory_rebound");
    const defaults = this.defaults.get();

    let next: PetInstanceConfig = {
      ...pet,
      workspacePath: canonicalPath,
      isCustomDirectory: true,
      status: pet.status === "workspace_unavailable" ? "active" : pet.status,
      workspaceUnavailableReason: null,
      nativeSessionState: "dormant",
      nativeRef: null,
      nativeSessionConfigHash: null,
      updatedAt: this.now(),
    };

    const synced = this.sync.syncWorkspace(next, defaults, { initializeIfMissing: cmd.initializeIfMissing });
    next = { ...next, workspaceRevision: synced.workspaceRevision };

    this.repo.write(() => this.repo.savePet(next));
    this.sync.writeManifest(next);
    return {
      petId: next.petId,
      workspacePath: next.workspacePath,
      workspaceRevision: next.workspaceRevision,
    };
  }

  unbindDirectory(petId: string): { petId: string; workspacePath: string; workspaceRevision: string | null } {
    const pet = this.requirePet(petId);
    this.callbacks.onPetSessionInvalidate?.(pet.petId, "directory_unbound");

    const defaultManagedPath = resolve(this.petsDir, pet.slug);
    const canonicalManaged = canonicalizeTargetDirectory(defaultManagedPath, true);
    this.validateDirectoryCandidate(canonicalManaged, pet.petId);

    const defaults = this.defaults.get();
    let next: PetInstanceConfig = {
      ...pet,
      workspacePath: canonicalManaged,
      isCustomDirectory: false,
      status: pet.status === "workspace_unavailable" ? "active" : pet.status,
      workspaceUnavailableReason: null,
      nativeSessionState: "dormant",
      nativeRef: null,
      nativeSessionConfigHash: null,
      updatedAt: this.now(),
    };

    // Non-destructive: old custom directory is left completely untouched on disk;
    // managed directory is initialized cleanly.
    const synced = this.sync.syncWorkspace(next, defaults, { initializeIfMissing: true });
    next = { ...next, workspaceRevision: synced.workspaceRevision };

    this.repo.write(() => this.repo.savePet(next));
    this.sync.writeManifest(next);
    return {
      petId: next.petId,
      workspacePath: next.workspacePath,
      workspaceRevision: next.workspaceRevision,
    };
  }

  grantWorkspace(cmd: CommandOf<"pet.grant.workspace">, grantedBy: string): { petId: string } {
    const pet = this.requirePet(cmd.petId);
    if (cmd.scopeKind === "project") {
      if (!this.repo.project(cmd.scopeId)) {
        throw new CommandError("not_found", `Project not found: ${cmd.scopeId}`);
      }
    } else {
      if (!this.repo.workspace(cmd.scopeId)) {
        throw new CommandError("not_found", `Workspace not found: ${cmd.scopeId}`);
      }
    }

    const filtered = pet.workspaceGrants.filter((g) => !(g.scopeKind === cmd.scopeKind && g.scopeId === cmd.scopeId));
    const nextGrants =
      cmd.access === null
        ? filtered
        : [
            ...filtered,
            {
              scopeKind: cmd.scopeKind,
              scopeId: cmd.scopeId,
              access: cmd.access,
              grantedAt: this.now(),
              grantedBy,
            },
          ];

    const next: PetInstanceConfig = {
      ...pet,
      workspaceGrants: nextGrants,
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.savePet(next));
    return { petId: pet.petId };
  }

  updateNotificationRule(cmd: CommandOf<"pet.notify.rule.update">): PetNotificationRule {
    if (cmd.petId !== null) {
      this.requirePet(cmd.petId);
    }
    const existing = this.repo.petNotificationRuleForPet(cmd.petId);
    const next: PetNotificationRule = {
      ruleId: existing?.ruleId ?? newId("pnr"),
      petId: cmd.petId,
      mode: cmd.mode,
      desktopLocal: cmd.desktopLocal ?? existing?.desktopLocal ?? true,
      mobileRedactedPush: cmd.mobileRedactedPush ?? existing?.mobileRedactedPush ?? true,
      outboundWebhookUrl:
        cmd.outboundWebhookUrl !== undefined ? cmd.outboundWebhookUrl : (existing?.outboundWebhookUrl ?? null),
      outboundWebhookCredentialId:
        cmd.outboundWebhookCredentialId !== undefined
          ? cmd.outboundWebhookCredentialId
          : (existing?.outboundWebhookCredentialId ?? null),
      outboundWebhookVerified:
        cmd.outboundWebhookUrl !== undefined && cmd.outboundWebhookUrl !== existing?.outboundWebhookUrl
          ? false
          : (existing?.outboundWebhookVerified ?? false),
    };
    this.repo.write(() => this.repo.savePetNotificationRule(next));
    return next;
  }

  listNotificationRules(petId: string): PetNotificationRule[] {
    this.requirePet(petId);
    const hostRule = this.repo.petNotificationRuleForPet(null);
    const petRule = this.repo.petNotificationRuleForPet(petId);
    return [hostRule, petRule].filter((r): r is PetNotificationRule => r !== null);
  }
}
