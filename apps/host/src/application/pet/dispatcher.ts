// Stage 1 Pet Execution Dispatcher:
// - Direct Executors (AgentAdapter) execution with zero agents/turns/items SQLite pollution
// - 5-level P0-P4 priority queue with >= 1 reserved P0 foreground slot
// - Warm native session reuse within idleCloseMs + workspaceRevision change reset + token revocation
// - Raw user prompt pass-through (zero prompt assembly)
// - 16ms delta coalescing, PetStreamPhase ephemeral SSE events, trace .jsonl + ToolOutputSpill (> 40 KiB)
// - Deterministic turns/out-<turnId>/ & attachments/<turnId>/ cleanup
// - Dual-plane publicDelivery ("published" | "silenced" | "missing") with zero raw stdout leak
// - Stage 1 Workers (scratch/<taskId>/<workerId>/ isolation) + P2 private_wake coalescing
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type WriteStream,
} from "node:fs";
import { basename, join } from "node:path";
import {
  type AgentEvent,
  type AgentSession,
  type AttachmentRef,
  type CommandOf,
  clampText,
  classifyApprovalRisk,
  type ExecutorId,
  type LibraryMcp,
  type ModelSelection,
  type NativeRef,
  type PermissionMode,
  type PermissionOption,
  type PetArtifact,
  type PetInstanceConfig,
  type PetPendingPermission,
  type PetPlanStep,
  type PetPriority,
  type PetPublicMessage,
  type PetSessionContinuity,
  type PetStreamPhase,
  type PetTokenPrincipal,
  type PetTraceEntry,
  type PetTurn,
  type PetTurnSourceKind,
  type PetWorkerSession,
  type ResolvedAttachment,
  type SkillDiscoveryEntry,
  type StartOptions,
  type TurnInput,
} from "@ramulus/core";
import { classifyPetFailure } from "@ramulus/pet";
import { type ProfileCatalog, resolvePetAdoption } from "@ramulus/profile";
import type { AttachmentStore } from "../../storage/attachments.ts";
import { INLINE_TOOL_OUTPUT_MAX_BYTES, ToolOutputSpill } from "../../storage/tool-outputs.ts";
import { newId } from "../../util/ids.ts";
import type { AgentAccessService } from "../agents/access.ts";
import type { AuthResolver } from "../agents/auth-resolver.ts";
import type { Executors } from "../agents/executors.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import { resolvePetExecution } from "./defaults.ts";
import type { PetRegistryService } from "./registry.ts";
import {
  assertPetPathContained,
  type PetWorkspaceSyncService,
  petArtifactsDir,
  petTracesDir,
  petTurnAttachmentsDir,
  petTurnOutputDir,
} from "./workspace-sync.ts";

const PRIORITY_RANK: Record<PetPriority, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
  P4: 4,
};

const DELTA_COALESCE_MS = 16;
const DEFAULT_PRIVATE_WAKE_COALESCE_MS = 250;

interface QueuedTask {
  taskKey: string;
  petId: string;
  role: "main" | "worker" | "delegate";
  workerId?: string;
  delegationId?: string;
  triggerId?: string | null;
  turnId: string;
  priority: PetPriority;
  enqueuedAt: number;
  seq: number;
  cancelled: boolean;
  execute: (signal: AbortSignal) => Promise<void>;
}

interface WarmSessionEntry {
  petId: string;
  role: "main" | "worker" | "delegate";
  session: AgentSession;
  executor: ExecutorId;
  model: string | null;
  effort: string | null;
  fast: boolean;
  permissionMode: PermissionMode;
  workspaceRevision: string | null;
  mcpDigest: string;
  untrustedSource: boolean;
  grantCap: "readonly_triage" | "standard";
  nativeRef: NativeRef | null;
  tokenTurnId: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
  busy: boolean;
  closing: boolean;
}

interface PendingPermissionEntry {
  permission: PetPendingPermission;
  session: AgentSession;
  options: PermissionOption[];
}

interface ActiveTurnRuntime {
  turnId: string;
  petId: string;
  role: "main" | "worker" | "delegate";
  workerId?: string;
  delegationId?: string;
  triggerId?: string | null;
  abortController: AbortController;
  session: AgentSession | null;
  sourceKind: PetTurnSourceKind;
  priority: PetPriority;
  grantCap: "readonly_triage" | "standard";
  untrustedSource: boolean;
  outputDirectory: string;
  scratchRelDir: string | null;
  delegationDir: string | null;
  brief: string | null;
  attachments: AttachmentRef[];
  triggerPayload: Record<string, unknown> | null;
}

interface PendingWakeState {
  timer: ReturnType<typeof setTimeout> | null;
  summaries: string[];
}

export class PetDispatcher {
  private readonly repo: CommandStore;
  private readonly registry: PetRegistryService;
  private readonly sync: PetWorkspaceSyncService;
  private readonly executors: Executors;
  private readonly agentAccess: AgentAccessService;
  private readonly authResolver: AuthResolver;
  private readonly attachments: AttachmentStore | undefined;
  private readonly profileCatalog: ProfileCatalog;
  private readonly hostId: string;
  private readonly dataDir: string;
  private readonly now: () => number;
  private readonly privateWakeCoalesceMs: number;
  private getLocalHostBaseUrl: (() => string | null) | undefined;

  private readonly queue: QueuedTask[] = [];
  private enqueueSeq = 0;
  private activeTotal = 0;
  private activeBackground = 0;
  private readonly activeMainByPet = new Set<string>();
  private readonly activeWorkersById = new Set<string>();
  private readonly activeDelegatesById = new Set<string>();
  private readonly activeTurns = new Map<string, ActiveTurnRuntime>();
  private readonly warmMainSessions = new Map<string, WarmSessionEntry>();
  private readonly warmWorkerSessions = new Map<string, WarmSessionEntry>();
  private readonly warmDelegateSessions = new Map<string, WarmSessionEntry>();
  private readonly pendingWakes = new Map<string, PendingWakeState>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly turnContextCache = new Map<string, Record<string, unknown>>();
  private closed = false;
  private onDelegateTurnFinished:
    | ((delegationId: string, status: PetTurn["status"], error: string | null) => void)
    | null = null;

  constructor(options: {
    repo: CommandStore;
    registry: PetRegistryService;
    sync: PetWorkspaceSyncService;
    executors: Executors;
    agentAccess: AgentAccessService;
    authResolver: AuthResolver;
    attachments?: AttachmentStore;
    profileCatalog: ProfileCatalog;
    hostId: string;
    dataDir: string;
    getLocalHostBaseUrl?: () => string | null;
    now?: () => number;
    privateWakeCoalesceMs?: number;
  }) {
    this.repo = options.repo;
    this.registry = options.registry;
    this.sync = options.sync;
    this.executors = options.executors;
    this.agentAccess = options.agentAccess;
    this.authResolver = options.authResolver;
    this.attachments = options.attachments;
    this.profileCatalog = options.profileCatalog;
    this.hostId = options.hostId;
    this.dataDir = options.dataDir;
    this.getLocalHostBaseUrl = options.getLocalHostBaseUrl;
    this.now = options.now ?? Date.now;
    this.privateWakeCoalesceMs = options.privateWakeCoalesceMs ?? DEFAULT_PRIVATE_WAKE_COALESCE_MS;
  }

  attachLocalHostBaseUrl(fn: () => string | null): void {
    this.getLocalHostBaseUrl = fn;
  }

  private emitPhase(
    petId: string,
    turnId: string,
    phase: PetStreamPhase["phase"],
    extra?: Omit<PetStreamPhase, "type" | "petId" | "turnId" | "phase" | "startedAt"> & { startedAt?: number },
  ): void {
    const ts = this.now();
    const toolTitle =
      extra?.toolTitle === undefined
        ? undefined
        : extra.toolTitle === null
          ? null
          : clampText(extra.toolTitle.trim(), 160) || null;
    const toolKind =
      extra?.toolKind === undefined
        ? undefined
        : extra.toolKind === null
          ? null
          : clampText(extra.toolKind.trim(), 48) || null;
    const detail =
      extra?.detail === undefined
        ? undefined
        : extra.detail === null
          ? null
          : clampText(extra.detail.trim(), 240) || null;
    const plan = extra?.plan !== undefined ? extra.plan.slice(0, 64) : undefined;
    this.repo.delta({
      type: "pet.phase",
      petId,
      turnId,
      phase,
      startedAt: extra?.startedAt ?? ts,
      ...(toolTitle !== undefined ? { toolTitle } : {}),
      ...(toolKind !== undefined ? { toolKind } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(plan !== undefined ? { plan } : {}),
      ...(extra?.thoughtDurationMs !== undefined ? { thoughtDurationMs: extra.thoughtDurationMs } : {}),
      lastEventAt: extra?.lastEventAt ?? ts,
    });
  }

  private emitTraceDelta(petId: string, turnId: string, entry: PetTraceEntry): void {
    this.repo.delta({
      type: "pet.trace.entry",
      petId,
      turnId,
      entry,
    });
  }

  private materializeUserAttachments(
    petId: string,
    turnId: string,
    messageId: string,
    refs: readonly AttachmentRef[] | undefined,
    ts: number,
  ): PetArtifact[] {
    if (!refs || refs.length === 0) return [];
    const artifacts: PetArtifact[] = [];
    for (const ref of refs) {
      const stored = this.attachments?.get(ref.id);
      if (!stored || !existsSync(stored.filePath)) continue;
      const artifactId = newId("part");
      const rawName = basename(ref.name || "attachment").replace(/[^\w.\-\u4e00-\u9fff ]+/g, "_") || "attachment";
      const safeName = rawName.slice(0, 120);
      const immutableRelPath = `artifacts/${artifactId}/${safeName}`;
      const destDir = join(petArtifactsDir(this.dataDir, petId), artifactId);
      mkdirSync(destDir, { recursive: true });
      const destPath = join(destDir, safeName);
      const tmpPath = `${destPath}.tmp-${process.pid}-${ts}`;
      try {
        copyFileSync(stored.filePath, tmpPath);
        renameSync(tmpPath, destPath);
      } catch {
        try {
          if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
        } catch {
          // ignore
        }
        continue;
      }
      artifacts.push({
        artifactId,
        petId,
        turnId,
        messageId,
        name: ref.name,
        mime: ref.mime,
        sizeBytes: ref.size,
        sha256: ref.sha256,
        sourceRelPath: ref.sourcePath ?? null,
        immutableRelPath,
        width: ref.width ?? null,
        height: ref.height ?? null,
        lqip: ref.lqip ?? null,
        createdAt: ts,
      });
    }
    return artifacts;
  }

  private resolveEffectiveMcpServer(server: LibraryMcp, accountId?: string | null): LibraryMcp {
    if (server.transport === "stdio") {
      if (!server.localOverride) return server;
      return {
        ...server,
        command: server.localOverride.command,
        args: server.localOverride.args,
        env: server.localOverride.env ?? server.env,
      };
    }
    const targetAcctId = accountId || server.activeHeaderAccountId;
    const activeAcct = targetAcctId ? server.headerAccounts?.find((a) => a.id === targetAcctId) : undefined;
    if (!activeAcct) return server;
    return {
      ...server,
      headers: activeAcct.headers.length > 0 ? activeAcct.headers : server.headers,
      bearerTokenEnv: activeAcct.bearerTokenEnv !== undefined ? activeAcct.bearerTokenEnv : server.bearerTokenEnv,
      bearerCredentialId:
        activeAcct.bearerCredentialId !== undefined ? activeAcct.bearerCredentialId : server.bearerCredentialId,
    };
  }

  private buildPetLibraryLaunch(
    pet: PetInstanceConfig,
    opts: {
      role: "main" | "worker" | "delegate";
      executor: ExecutorId;
      readOnly: boolean;
      allowPetMcp: boolean;
    },
  ): {
    library: StartOptions["library"];
    digest: string;
  } {
    const servers: Array<{ name: string; server: LibraryMcp }> = [];

    if (opts.allowPetMcp) {
      const entries = this.repo.library();
      // Merge Host-shared Pet defaults first, then Pet-specific bindings (so per-Pet overrides win)
      const defaults = this.registry.getDefaults();
      const bindingById = new Map<string, "enable" | "disable">();
      for (const b of defaults.libraryBindings) bindingById.set(b.entryId, b.mode);
      for (const b of pet.libraryBindings) bindingById.set(b.entryId, b.mode);

      const baseUrl = this.getLocalHostBaseUrl?.() ?? null;
      const seenNames = new Set<string>();

      for (const entry of entries) {
        if (entry.disabled || entry.offHere || entry.resource.kind !== "mcp") continue;
        if (bindingById.get(entry.id) !== "enable") continue;

        const serverName = `ramulus-${entry.resource.name}`;
        if (seenNames.has(serverName)) continue;
        seenNames.add(serverName);

        const effective = this.resolveEffectiveMcpServer(entry.resource.server, null);
        if (effective.transport !== "stdio" && baseUrl) {
          const needsHostProxy = Boolean(
            effective.oauth ||
              effective.bearerCredentialId ||
              effective.headers?.some((h) => h.credentialId) ||
              effective.disabledTools?.length,
          );
          if (needsHostProxy) {
            servers.push({
              name: serverName,
              server: {
                transport: "http",
                url: `${baseUrl}/mcp/proxy/${encodeURIComponent(entry.id)}`,
                bearerTokenEnv: null,
                ...(effective.disabledTools?.length ? { disabledTools: effective.disabledTools } : {}),
                ...(effective.startupTimeoutSec !== undefined
                  ? { startupTimeoutSec: effective.startupTimeoutSec }
                  : {}),
                ...(effective.routerPolicy !== undefined ? { routerPolicy: effective.routerPolicy } : {}),
              },
            });
            continue;
          }
        }
        servers.push({ name: serverName, server: effective });
      }
    }

    // Resolve role-scoped built-in `ramulus-env` System Skill Router + compact L0 Environment Guidance.
    // Pet's own Library instructions/skills stay in `<petDir>` via PetWorkspaceSyncService; passing `entries: []`
    // here mounts all general built-in Ramulus skills + strictly the matching `ramulus-pet-<role>` skill
    // without duplicating user Library files or leaking cross-role Pet skills.
    const resolvedAdoption = resolvePetAdoption({
      catalog: this.profileCatalog,
      libraryEntries: [],
      workspaceId: `pet:${pet.petId}`,
      executor: opts.executor,
      cliVersion: "1",
      petRole: opts.role,
      readOnly: opts.readOnly,
      guidanceScenario: "pet",
      builtinSkillsPolicy: this.repo.librarySettings().builtinSkills,
      workspaceGrants: pet.workspaceGrants,
    });
    const adoption = resolvedAdoption.adoption;

    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          role: opts.role,
          readOnly: opts.readOnly,
          l0Bootstrap: adoption.l0Bootstrap ?? "",
          skills: adoption.skills.map((s) => `${s.name}:${s.digest ?? ""}`),
          servers: servers.map((s) => ({
            name: s.name,
            transport: s.server.transport,
            url: s.server.transport === "stdio" ? s.server.command : s.server.url,
            disabledTools: s.server.disabledTools ?? [],
          })),
        }),
      )
      .digest("hex")
      .slice(0, 16);

    const dir = join(this.dataDir, "library", "pets", pet.petId, opts.role);
    mkdirSync(dir, { recursive: true });
    return {
      library: {
        instructions: adoption.l0Bootstrap ?? "",
        ...(adoption.l0Bootstrap ? { l0Bootstrap: adoption.l0Bootstrap } : {}),
        skills: adoption.skills,
        hooks: [],
        servers,
        guidanceScenario: "pet",
        directory: dir,
      },
      digest,
    };
  }

  private computeMainSessionConfigHash(
    resolved: {
      executor: ExecutorId;
      model: string | null;
      effort: string | null;
      fast: boolean;
      permissionMode: PermissionMode;
    },
    workspaceRevision: string | null,
    mcpDigest: string,
  ): string {
    return createHash("sha256")
      .update(
        JSON.stringify({
          executor: resolved.executor,
          model: resolved.model,
          effort: resolved.effort,
          fast: resolved.fast,
          permissionMode: resolved.permissionMode,
          workspaceRevision,
          mcpDigest,
        }),
      )
      .digest("hex")
      .slice(0, 24);
  }

  listPendingPermissions(petId?: string): PetPendingPermission[] {
    const out: PetPendingPermission[] = [];
    for (const item of this.pendingPermissions.values()) {
      if (!petId || item.permission.petId === petId) {
        out.push(item.permission);
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  private resolvePermissionsForTurn(turnId: string, decision: "cancelled"): void {
    const matching: PendingPermissionEntry[] = [];
    for (const [reqId, entry] of this.pendingPermissions.entries()) {
      if (entry.permission.turnId === turnId) {
        matching.push(entry);
        this.pendingPermissions.delete(reqId);
      }
    }
    if (matching.length === 0) return;
    this.repo.write(() => {
      for (const entry of matching) {
        this.repo.petPermissionResolved(
          entry.permission.petId,
          entry.permission.turnId,
          entry.permission.requestId,
          decision,
        );
      }
    });
  }

  async answerPermission(cmd: CommandOf<"pet.permission.answer">): Promise<{ requestId: string; decision: string }> {
    this.registry.requirePet(cmd.petId);
    const entry = this.pendingPermissions.get(cmd.requestId);
    if (!entry || entry.permission.petId !== cmd.petId || entry.permission.turnId !== cmd.turnId) {
      throw new CommandError("not_found", `Pending permission request not found: ${cmd.requestId}`);
    }
    const pickOption = (): PermissionOption | undefined => {
      if (cmd.decision === "allow_always") {
        return (
          entry.options.find((o) => o.kind === "allow_always") ??
          entry.options.find((o) => o.kind === "allow_once") ??
          entry.options[0]
        );
      }
      if (cmd.decision === "allow") {
        return (
          entry.options.find((o) => o.kind === "allow_once") ??
          entry.options.find((o) => o.kind === "allow_always") ??
          entry.options[0]
        );
      }
      return (
        entry.options.find((o) => o.kind === "reject_once") ??
        entry.options.find((o) => o.kind === "reject_always") ??
        entry.options.at(-1)
      );
    };
    const chosen = pickOption();
    this.pendingPermissions.delete(cmd.requestId);
    this.repo.write(() => {
      this.repo.petPermissionResolved(cmd.petId, cmd.turnId, cmd.requestId, cmd.decision);
    });
    if (chosen) {
      await entry.session.answer(cmd.requestId, { kind: "permission", optionId: chosen.id });
    }
    this.emitPhase(cmd.petId, cmd.turnId, "thinking");
    return { requestId: cmd.requestId, decision: cmd.decision };
  }

  private resolveTurnAttachments(refs?: readonly AttachmentRef[]): ResolvedAttachment[] {
    if (!refs || refs.length === 0) return [];
    const resolved: ResolvedAttachment[] = [];
    for (const ref of refs) {
      const stored = this.attachments?.get(ref.id);
      if (stored) {
        resolved.push({
          ...ref,
          filePath: stored.filePath,
        });
      } else {
        resolved.push({ ...ref });
      }
    }
    return resolved;
  }

  // ── Public Command Entry Points ──

  sendUserMessage(cmd: CommandOf<"pet.send">): { messageId: string; turnId: string; queued: boolean } {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    if (pet.status === "paused") {
      throw new CommandError("invalid_state", "Pet is paused; resume it before sending messages");
    }
    if (pet.status === "archived") {
      throw new CommandError("archived", "Pet is archived");
    }

    const defaults = this.registry.getDefaults();
    const synced = this.sync.syncWorkspace(pet, defaults);
    const updatedPet: PetInstanceConfig = { ...pet, workspaceRevision: synced.workspaceRevision };

    // If steering an active Main session turn
    const warm = this.warmMainSessions.get(pet.petId);
    if (cmd.mode === "steer" && warm?.busy && warm.session.steer) {
      const ts = this.now();
      const messageId = newId("pmsg");
      const userArtifacts = this.materializeUserAttachments(
        pet.petId,
        warm.tokenTurnId,
        messageId,
        cmd.attachments,
        ts,
      );
      const resolvedAtts = this.resolveTurnAttachments(cmd.attachments);
      this.repo.write(() => {
        const seq = this.repo.nextPetMessageSeq(pet.petId);
        const nextLastRead = Math.max(updatedPet.lastReadSeq ?? 0, seq);
        if (synced.workspaceRevision !== pet.workspaceRevision || nextLastRead !== (pet.lastReadSeq ?? 0)) {
          this.repo.savePet({ ...updatedPet, lastReadSeq: nextLastRead });
        }
        const msg: PetPublicMessage = {
          messageId,
          seq,
          petId: pet.petId,
          hostId: this.hostId,
          turnId: warm.tokenTurnId,
          role: "user",
          intent: null,
          mood: null,
          text: cmd.text,
          sourceKind: "chat",
          sourceLabel: null,
          matterId: cmd.matterId ?? null,
          urgency: "normal",
          choices: [],
          refs: cmd.refs ?? [],
          artifacts: userArtifacts,
          execSummary: null,
          clientCommandId: cmd.commandId,
          createdAt: ts,
        };
        this.repo.savePetMessage(msg);
        for (const art of userArtifacts) this.repo.savePetArtifact(art);
      });
      void warm.session
        .steer({
          text: cmd.text,
          mentions: [],
          ...(resolvedAtts.length > 0 ? { attachments: resolvedAtts } : {}),
        })
        .catch((err) => {
          console.error("[pet-dispatcher] steer failed:", err);
        });
      return { messageId, turnId: warm.tokenTurnId, queued: false };
    }

    const ts = this.now();
    const messageId = newId("pmsg");
    const turnId = newId("pturn");
    const resolved = resolvePetExecution({ defaults, pet: updatedPet, role: "main", executors: this.executors });
    const userArtifacts = this.materializeUserAttachments(pet.petId, turnId, messageId, cmd.attachments, ts);

    const turn: PetTurn = {
      turnId,
      petId: pet.petId,
      priority: "P0",
      sourceKind: "chat",
      triggerId: null,
      triggerRunId: null,
      untrustedSource: false,
      grantCap: "standard",
      status: "queued",
      publicDelivery: null,
      silenceReason: null,
      executor: resolved.executor,
      model: resolved.model,
      nativeSessionId: warm?.nativeRef?.nativeId ?? pet.nativeRef?.nativeId ?? null,
      sessionResetReason: null,
      sessionContinuity: null,
      workspaceRevision: synced.workspaceRevision,
      inputPreview: (cmd.text || userArtifacts.map((a) => `[${a.name}]`).join(" ")).slice(0, 400),
      originMessageId: messageId,
      traceRelPath: `traces/${turnId}.jsonl`,
      toolCount: 0,
      activeTool: null,
      plan: [],
      thoughtDurationMs: null,
      lastEventAt: ts,
      error: null,
      failureCode: null,
      retryAt: null,
      queuedAt: ts,
      startedAt: null,
      endedAt: null,
    };

    this.repo.write(() => {
      const seq = this.repo.nextPetMessageSeq(pet.petId);
      const nextLastRead = Math.max(updatedPet.lastReadSeq ?? 0, seq);
      if (synced.workspaceRevision !== pet.workspaceRevision || nextLastRead !== (pet.lastReadSeq ?? 0)) {
        this.repo.savePet({ ...updatedPet, lastReadSeq: nextLastRead });
      }
      const userMsg: PetPublicMessage = {
        messageId,
        seq,
        petId: pet.petId,
        hostId: this.hostId,
        turnId,
        role: "user",
        intent: null,
        mood: null,
        text: cmd.text,
        sourceKind: "chat",
        sourceLabel: null,
        matterId: cmd.matterId ?? null,
        urgency: "normal",
        choices: [],
        refs: cmd.refs ?? [],
        artifacts: userArtifacts,
        execSummary: null,
        clientCommandId: cmd.commandId,
        createdAt: ts,
      };
      this.repo.savePetMessage(userMsg);
      for (const art of userArtifacts) this.repo.savePetArtifact(art);
      this.repo.savePetTurn(turn);
    });

    this.emitPhase(pet.petId, turnId, "queued");

    this.enqueueTurn({
      petId: pet.petId,
      role: "main",
      turnId,
      priority: "P0",
      sourceKind: "chat",
      promptText: cmd.text,
      attachments: cmd.attachments ?? [],
      untrustedSource: false,
      grantCap: "standard",
    });

    return { messageId, turnId, queued: true };
  }

  /**
   * Enqueues a background or wake turn on the Pet's Main Session (used by Stage 1 worker wakes
   * and Stage 2-3 triggers/delegations).
   */
  enqueueMainTurn(input: {
    petId: string;
    priority: PetPriority;
    sourceKind: PetTurnSourceKind;
    promptText: string;
    triggerId?: string | null;
    triggerRunId?: string | null;
    untrustedSource?: boolean;
    grantCap?: "readonly_triage" | "standard";
    triggerPayload?: Record<string, unknown> | null;
  }): { turnId: string } {
    const pet = this.registry.checkAvailability(input.petId, { throwIfUnavailable: true });
    if (pet.status === "archived" || pet.status === "paused") {
      throw new CommandError("invalid_state", `Pet is ${pet.status}`);
    }
    const defaults = this.registry.getDefaults();
    const synced = this.sync.syncWorkspace(pet, defaults);
    const resolved = resolvePetExecution({ defaults, pet, role: "main", executors: this.executors });
    const ts = this.now();
    const turnId = newId("pturn");
    const untrustedSource = input.untrustedSource ?? false;
    const grantCap = untrustedSource ? "readonly_triage" : (input.grantCap ?? "standard");

    const turn: PetTurn = {
      turnId,
      petId: pet.petId,
      priority: input.priority,
      sourceKind: input.sourceKind,
      triggerId: input.triggerId ?? null,
      triggerRunId: input.triggerRunId ?? null,
      untrustedSource,
      grantCap,
      status: "queued",
      publicDelivery: null,
      silenceReason: null,
      executor: resolved.executor,
      model: resolved.model,
      nativeSessionId: null,
      sessionResetReason: null,
      workspaceRevision: synced.workspaceRevision,
      inputPreview: input.promptText.slice(0, 400),
      traceRelPath: `traces/${turnId}.jsonl`,
      toolCount: 0,
      error: null,
      queuedAt: ts,
      startedAt: null,
      endedAt: null,
    };

    this.repo.write(() => {
      this.repo.savePetTurn(turn);
    });
    this.emitPhase(pet.petId, turnId, "queued");

    this.enqueueTurn({
      petId: pet.petId,
      role: "main",
      turnId,
      priority: input.priority,
      sourceKind: input.sourceKind,
      promptText: input.promptText,
      attachments: [],
      untrustedSource,
      grantCap,
      triggerId: input.triggerId ?? null,
      triggerPayload: input.triggerPayload ?? null,
    });

    return { turnId };
  }

  attachDelegateCallback(
    cb: ((delegationId: string, status: PetTurn["status"], error: string | null) => void) | null,
  ): void {
    this.onDelegateTurnFinished = cb;
  }

  getCapacityCounts(): { active: number; queued: number } {
    return { active: this.activeTotal, queued: this.queue.length };
  }

  hasActiveTurnForTrigger(triggerId: string): boolean {
    for (const q of this.queue) {
      if (!q.cancelled && q.triggerId === triggerId) return true;
    }
    for (const a of this.activeTurns.values()) {
      if (a.triggerId === triggerId) return true;
    }
    return false;
  }

  enqueueDelegateTurn(input: {
    petId: string;
    delegationId: string;
    promptText: string;
    delegationDir: string;
    attachments?: Array<{ name: string; mime: string; sizeBytes: number; sha256: string; path: string }>;
    onTurnDone?: (status: PetTurn["status"], error: string | null) => void;
  }): { turnId: string } {
    const pet = this.registry.checkAvailability(input.petId, { throwIfUnavailable: true });
    if (pet.status === "archived" || pet.status === "paused") {
      throw new CommandError("invalid_state", `Target Pet is ${pet.status}`);
    }
    const defaults = this.registry.getDefaults();
    const synced = this.sync.syncWorkspace(pet, defaults);
    const resolved = resolvePetExecution({ defaults, pet, role: "delegate", executors: this.executors });
    const ts = this.now();
    const turnId = newId("pturn");

    const turn: PetTurn = {
      turnId,
      petId: pet.petId,
      priority: "P2",
      sourceKind: "internal_wake",
      triggerId: null,
      triggerRunId: null,
      untrustedSource: false,
      grantCap: "standard",
      status: "queued",
      publicDelivery: "silenced",
      silenceReason: "delegate_private_execution",
      executor: resolved.executor,
      model: resolved.model,
      nativeSessionId: null,
      sessionResetReason: null,
      workspaceRevision: synced.workspaceRevision,
      inputPreview: input.promptText.slice(0, 400),
      traceRelPath: `traces/${turnId}.jsonl`,
      toolCount: 0,
      error: null,
      queuedAt: ts,
      startedAt: null,
      endedAt: null,
    };

    this.repo.write(() => {
      this.repo.savePetTurn(turn, { emit: false });
    });

    this.enqueueTurn({
      petId: pet.petId,
      role: "delegate",
      delegationId: input.delegationId,
      delegationDir: input.delegationDir,
      turnId,
      priority: "P2",
      sourceKind: "internal_wake",
      promptText: input.promptText,
      attachments: [],
      delegationAttachments: input.attachments ?? [],
      untrustedSource: false,
      grantCap: "standard",
      ...(input.onTurnDone ? { onTurnDone: input.onTurnDone } : {}),
    });

    return { turnId };
  }

  async cancelDelegateTurns(delegationId: string): Promise<void> {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const queued = this.queue[i];
      if (queued?.delegationId === delegationId) {
        queued.cancelled = true;
        this.queue.splice(i, 1);
      }
    }
    for (const active of this.activeTurns.values()) {
      if (active.delegationId === delegationId) {
        active.abortController.abort();
        await active.session?.cancel().catch(() => {});
      }
    }
    const warm = this.warmDelegateSessions.get(delegationId);
    if (warm) {
      this.warmDelegateSessions.delete(delegationId);
      await this.closeWarmSession(warm, "delegation_cancelled");
    }
  }

  async cancelTurn(cmd: CommandOf<"pet.turn.cancel">): Promise<{ turnId: string; status: string; withdrawn?: string }> {
    this.registry.requirePet(cmd.petId);
    const turn = this.repo.petTurn(cmd.turnId);
    if (!turn || turn.petId !== cmd.petId) {
      throw new CommandError("not_found", `Pet turn not found: ${cmd.turnId}`);
    }

    // Remove if still queued
    const queuedIdx = this.queue.findIndex((q) => q.turnId === cmd.turnId);
    const queuedItem = queuedIdx >= 0 ? this.queue[queuedIdx] : undefined;
    if (queuedItem) {
      queuedItem.cancelled = true;
      this.queue.splice(queuedIdx, 1);
      const ts = this.now();
      let withdrawn = false;
      this.repo.write(() => {
        const latest = this.repo.petTurn(cmd.turnId);
        if (latest) {
          this.repo.savePetTurn({
            ...latest,
            status: "cancelled",
            publicDelivery: latest.publicDelivery ?? "silenced",
            silenceReason:
              latest.silenceReason ?? (cmd.withdrawMessage ? "withdrawn_by_user" : "cancelled_while_queued"),
            failureCode: "cancelled",
            endedAt: ts,
          });
          if (cmd.withdrawMessage && latest.originMessageId) {
            withdrawn = this.repo.deletePetMessage(cmd.petId, latest.originMessageId);
          }
        }
      });
      return { turnId: cmd.turnId, status: "cancelled", ...(withdrawn ? { withdrawn: "true" } : {}) };
    }

    const active = this.activeTurns.get(cmd.turnId);
    if (active) {
      this.resolvePermissionsForTurn(cmd.turnId, "cancelled");
      active.abortController.abort();
      if (active.session) {
        await active.session.cancel().catch(() => {});
      }
      return { turnId: cmd.turnId, status: "cancelled" };
    }

    return { turnId: cmd.turnId, status: turn.status };
  }

  retryTurn(cmd: CommandOf<"pet.turn.retry">): { turnId: string; retriedTurnId: string } {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    if (pet.status === "paused" || pet.status === "archived") {
      throw new CommandError("invalid_state", `Pet is ${pet.status}`);
    }
    const prev = this.repo.petTurn(cmd.turnId);
    if (!prev || prev.petId !== cmd.petId) {
      throw new CommandError("not_found", `Pet turn not found: ${cmd.turnId}`);
    }
    if (prev.status === "queued" || prev.status === "running") {
      throw new CommandError("invalid_state", "Turn is already running or queued");
    }

    const originMsg = prev.originMessageId ? this.repo.petMessage(prev.originMessageId) : null;
    const promptText = originMsg?.text ?? prev.inputPreview;
    if (!promptText.trim() && !originMsg?.artifacts.length) {
      throw new CommandError("invalid_state", "Cannot retry an empty turn");
    }

    const defaults = this.registry.getDefaults();
    const synced = this.sync.syncWorkspace(pet, defaults);
    const updatedPet: PetInstanceConfig = { ...pet, workspaceRevision: synced.workspaceRevision };
    const resolved = resolvePetExecution({ defaults, pet: updatedPet, role: "main", executors: this.executors });
    const ts = this.now();
    const newTurnId = newId("pturn");

    const nextTurn: PetTurn = {
      turnId: newTurnId,
      petId: pet.petId,
      priority: "P0",
      sourceKind: prev.sourceKind === "cli" ? "cli" : "chat",
      triggerId: prev.triggerId,
      triggerRunId: prev.triggerRunId,
      untrustedSource: prev.untrustedSource,
      grantCap: prev.grantCap ?? "standard",
      status: "queued",
      publicDelivery: null,
      silenceReason: null,
      executor: resolved.executor,
      model: resolved.model,
      nativeSessionId: this.warmMainSessions.get(pet.petId)?.nativeRef?.nativeId ?? pet.nativeRef?.nativeId ?? null,
      sessionResetReason: null,
      sessionContinuity: null,
      workspaceRevision: synced.workspaceRevision,
      inputPreview: promptText.slice(0, 400),
      originMessageId: prev.originMessageId ?? null,
      traceRelPath: `traces/${newTurnId}.jsonl`,
      toolCount: 0,
      activeTool: null,
      plan: [],
      thoughtDurationMs: null,
      lastEventAt: ts,
      error: null,
      failureCode: null,
      retryAt: null,
      queuedAt: ts,
      startedAt: null,
      endedAt: null,
    };

    this.repo.write(() => {
      if (synced.workspaceRevision !== pet.workspaceRevision) {
        this.repo.savePet(updatedPet);
      }
      this.repo.savePetTurn(nextTurn);
    });

    this.emitPhase(pet.petId, newTurnId, "queued");
    this.enqueueTurn({
      petId: pet.petId,
      role: "main",
      turnId: newTurnId,
      priority: "P0",
      sourceKind: nextTurn.sourceKind,
      promptText,
      attachments: [],
      untrustedSource: nextTurn.untrustedSource,
      grantCap: nextTurn.grantCap ?? "standard",
    });

    return { turnId: newTurnId, retriedTurnId: cmd.turnId };
  }

  checkTurn(cmd: CommandOf<"pet.turn.check">): { turnId: string; status: PetTurn["status"] } {
    this.registry.requirePet(cmd.petId);
    const turn = this.repo.petTurn(cmd.turnId);
    if (!turn || turn.petId !== cmd.petId) {
      throw new CommandError("not_found", `Pet turn not found: ${cmd.turnId}`);
    }
    if (this.activeTurns.has(cmd.turnId)) {
      return { turnId: cmd.turnId, status: "running" };
    }
    if (this.queue.some((q) => !q.cancelled && q.turnId === cmd.turnId)) {
      return { turnId: cmd.turnId, status: "queued" };
    }
    if (turn.status !== "unknown") {
      return { turnId: cmd.turnId, status: turn.status };
    }
    // Check if a public reply was actually published before the stream dropped
    const recent = this.repo.petMessages(cmd.petId, { limit: 100 }).messages;
    const published = recent.some((m) => m.turnId === cmd.turnId && m.role === "pet");
    const ts = this.now();
    const nextStatus: PetTurn["status"] = published ? "completed" : "failed";
    this.repo.write(() => {
      const latest = this.repo.petTurn(cmd.turnId);
      if (!latest) return;
      this.repo.savePetTurn({
        ...latest,
        status: nextStatus,
        publicDelivery: published ? "published" : (latest.publicDelivery ?? "missing"),
        failureCode: published ? null : (latest.failureCode ?? "provider_network"),
        endedAt: latest.endedAt ?? ts,
      });
    });
    return { turnId: cmd.turnId, status: nextStatus };
  }

  // ── Stage 1 Worker Operations ──

  startWorker(
    cmd: CommandOf<"pet.worker.start">,
    internalOpts?: {
      scratchRelDir?: string;
      grantCap?: "readonly_triage" | "standard";
      priority?: PetPriority;
      onTurnDone?: (status: PetTurn["status"], error: string | null) => void;
    },
  ): PetWorkerSession {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    if (pet.status === "archived" || pet.status === "paused") {
      throw new CommandError("invalid_state", `Pet is ${pet.status}`);
    }
    const defaults = this.registry.getDefaults();
    const activeWorkers = this.repo
      .petWorkers(pet.petId)
      .filter((w) => w.status === "queued" || w.status === "running" || w.status === "idle");
    if (activeWorkers.length >= defaults.maxConcurrentWorkersPerPet) {
      throw new CommandError(
        "slot_limit",
        `Pet worker limit reached (${defaults.maxConcurrentWorkersPerPet}); stop or archive an existing worker first`,
      );
    }

    if (cmd.matterId) {
      const matter = this.repo.petMatter(cmd.matterId);
      if (!matter || matter.petId !== pet.petId) {
        throw new CommandError("not_found", `Matter not found: ${cmd.matterId}`);
      }
    }

    const taskId = cmd.taskId ?? newId("task");
    const workerId = newId("pw");
    const scratchRelDir = internalOpts?.scratchRelDir ?? `scratch/${taskId}/${workerId}/`;
    const scratchCheck = assertPetPathContained(pet.workspacePath, scratchRelDir.replace(/\/+$/, ""), {
      allowMissing: true,
    });
    mkdirSync(scratchCheck.absPath, { recursive: true });

    const resolved = resolvePetExecution({
      defaults,
      pet,
      role: "worker",
      executors: this.executors,
      override: {
        ...(cmd.executor !== undefined ? { executor: cmd.executor } : {}),
        ...(cmd.model !== undefined ? { model: cmd.model } : {}),
        ...(cmd.effort !== undefined ? { effort: cmd.effort } : {}),
      },
    });

    const ts = this.now();
    const worker: PetWorkerSession = {
      workerId,
      petId: pet.petId,
      taskId,
      matterId: cmd.matterId ?? null,
      coordinationId: cmd.coordinationId ?? null,
      title: cmd.title,
      brief: cmd.brief,
      scratchRelDir,
      status: "queued",
      executor: resolved.executor,
      model: resolved.model,
      latestProgress: null,
      reportSummary: null,
      reportArtifacts: [],
      createdAt: ts,
      updatedAt: ts,
      endedAt: null,
    };

    const priority = internalOpts?.priority ?? "P3";
    const grantCap = internalOpts?.grantCap ?? "standard";
    const turnId = newId("pturn");
    const turn: PetTurn = {
      turnId,
      petId: pet.petId,
      priority,
      sourceKind: "internal_wake",
      triggerId: null,
      triggerRunId: null,
      untrustedSource: false,
      grantCap,
      status: "queued",
      publicDelivery: "silenced",
      silenceReason: "worker_private_execution",
      executor: resolved.executor,
      model: resolved.model,
      nativeSessionId: null,
      sessionResetReason: null,
      workspaceRevision: pet.workspaceRevision,
      inputPreview: cmd.brief.slice(0, 400),
      traceRelPath: `traces/${turnId}.jsonl`,
      toolCount: 0,
      error: null,
      queuedAt: ts,
      startedAt: null,
      endedAt: null,
    };

    this.repo.write(() => {
      this.repo.savePetWorker(worker);
      this.repo.savePetTurn(turn, { emit: false });
      if (cmd.matterId) {
        const matter = this.repo.petMatter(cmd.matterId);
        if (matter && !matter.linkedWorkerIds.includes(workerId)) {
          this.repo.savePetMatter({
            ...matter,
            linkedWorkerIds: [...matter.linkedWorkerIds, workerId],
            updatedAt: ts,
          });
        }
      }
    });

    this.enqueueTurn({
      petId: pet.petId,
      role: "worker",
      workerId,
      turnId,
      priority,
      sourceKind: "internal_wake",
      promptText: cmd.brief,
      attachments: [],
      untrustedSource: false,
      grantCap,
      scratchRelDir,
      workerOverride: {
        ...(cmd.executor !== undefined ? { executor: cmd.executor } : {}),
        ...(cmd.model !== undefined ? { model: cmd.model } : {}),
        ...(cmd.effort !== undefined ? { effort: cmd.effort } : {}),
      },
      ...(internalOpts?.onTurnDone ? { onTurnDone: internalOpts.onTurnDone } : {}),
    });

    return worker;
  }

  sendWorkerMessage(cmd: CommandOf<"pet.worker.send">): { workerId: string; turnId: string } {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    const worker = this.repo.petWorker(cmd.workerId);
    if (!worker || worker.petId !== pet.petId) {
      throw new CommandError("not_found", `Pet worker not found: ${cmd.workerId}`);
    }
    if (worker.status === "archived" || worker.status === "stopped") {
      throw new CommandError("invalid_state", `Worker is ${worker.status}`);
    }

    const ts = this.now();
    const turnId = newId("pturn");
    const turn: PetTurn = {
      turnId,
      petId: pet.petId,
      priority: "P3",
      sourceKind: "internal_wake",
      triggerId: null,
      triggerRunId: null,
      untrustedSource: false,
      grantCap: "standard",
      status: "queued",
      publicDelivery: "silenced",
      silenceReason: "worker_private_execution",
      executor: worker.executor,
      model: worker.model,
      nativeSessionId: null,
      sessionResetReason: null,
      workspaceRevision: pet.workspaceRevision,
      inputPreview: cmd.text.slice(0, 400),
      traceRelPath: `traces/${turnId}.jsonl`,
      toolCount: 0,
      error: null,
      queuedAt: ts,
      startedAt: null,
      endedAt: null,
    };

    this.repo.write(() => {
      this.repo.savePetWorker({
        ...worker,
        status: "queued",
        reportSummary: null,
        endedAt: null,
        updatedAt: ts,
      });
      this.repo.savePetTurn(turn, { emit: false });
    });

    this.enqueueTurn({
      petId: pet.petId,
      role: "worker",
      workerId: worker.workerId,
      turnId,
      priority: "P3",
      sourceKind: "internal_wake",
      promptText: cmd.text,
      attachments: [],
      untrustedSource: false,
      grantCap: "standard",
      scratchRelDir: worker.scratchRelDir,
      workerOverride: { executor: worker.executor, model: worker.model },
    });

    return { workerId: worker.workerId, turnId };
  }

  async stopWorker(cmd: CommandOf<"pet.worker.stop">): Promise<PetWorkerSession> {
    this.registry.requirePet(cmd.petId);
    const worker = this.repo.petWorker(cmd.workerId);
    if (!worker || worker.petId !== cmd.petId) {
      throw new CommandError("not_found", `Pet worker not found: ${cmd.workerId}`);
    }

    for (let i = this.queue.length - 1; i >= 0; i--) {
      const queued = this.queue[i];
      if (queued?.workerId === worker.workerId) {
        queued.cancelled = true;
        this.queue.splice(i, 1);
      }
    }

    for (const active of this.activeTurns.values()) {
      if (active.workerId === worker.workerId) {
        active.abortController.abort();
        await active.session?.cancel().catch(() => {});
      }
    }

    const warm = this.warmWorkerSessions.get(worker.workerId);
    if (warm) {
      await this.closeWarmSession(warm, "worker_stopped");
      this.warmWorkerSessions.delete(worker.workerId);
    }

    const ts = this.now();
    const updated: PetWorkerSession = {
      ...worker,
      status: "stopped",
      updatedAt: ts,
      endedAt: ts,
    };
    this.repo.write(() => this.repo.savePetWorker(updated));
    return updated;
  }

  async archiveWorker(cmd: CommandOf<"pet.worker.archive">): Promise<PetWorkerSession> {
    const stopped = await this.stopWorker({
      type: "pet.worker.stop",
      commandId: cmd.commandId,
      petId: cmd.petId,
      workerId: cmd.workerId,
    });
    const archived: PetWorkerSession = {
      ...stopped,
      status: "archived",
      updatedAt: this.now(),
    };
    this.repo.write(() => this.repo.savePetWorker(archived));
    return archived;
  }

  /** Coalesces multiple Worker completions/reports into a single `P2 private_wake` Main turn. */
  schedulePrivateWake(petId: string, summary: string): void {
    if (this.closed) return;
    const pet = this.repo.pet(petId);
    if (!pet || pet.status === "archived" || pet.status === "paused" || pet.status === "workspace_unavailable") {
      return;
    }

    let state = this.pendingWakes.get(petId);
    if (!state) {
      state = { timer: null, summaries: [] };
      this.pendingWakes.set(petId, state);
    }
    state.summaries.push(summary);
    if (state.timer) return;

    state.timer = setTimeout(() => {
      const current = this.pendingWakes.get(petId);
      this.pendingWakes.delete(petId);
      if (!current || this.closed) return;
      const combined = current.summaries.join("\n\n");
      try {
        this.enqueueMainTurn({
          petId,
          priority: "P2",
          sourceKind: "internal_wake",
          promptText: combined,
          untrustedSource: false,
          grantCap: "standard",
        });
      } catch {
        // Ignore if Pet became unavailable/archived while coalescing
      }
    }, this.privateWakeCoalesceMs);
    state.timer.unref?.();
  }

  // ── Priority Queue Scheduler ──

  private enqueueTurn(input: {
    petId: string;
    role: "main" | "worker" | "delegate";
    workerId?: string;
    delegationId?: string;
    delegationDir?: string | null;
    triggerId?: string | null;
    turnId: string;
    priority: PetPriority;
    sourceKind: PetTurnSourceKind;
    promptText: string;
    attachments: AttachmentRef[];
    delegationAttachments?: Array<{ name: string; mime: string; sizeBytes: number; sha256: string; path: string }>;
    untrustedSource: boolean;
    grantCap: "readonly_triage" | "standard";
    scratchRelDir?: string | null;
    triggerPayload?: Record<string, unknown> | null;
    workerOverride?: { executor?: ExecutorId | null; model?: string | null; effort?: string | null };
    onTurnDone?: (status: PetTurn["status"], error: string | null) => void;
  }): void {
    const task: QueuedTask = {
      taskKey:
        input.role === "main"
          ? `main:${input.petId}`
          : input.role === "worker"
            ? `worker:${input.workerId}`
            : `delegate:${input.delegationId}`,
      petId: input.petId,
      role: input.role,
      ...(input.workerId ? { workerId: input.workerId } : {}),
      ...(input.delegationId ? { delegationId: input.delegationId } : {}),
      ...(input.triggerId !== undefined ? { triggerId: input.triggerId } : {}),
      turnId: input.turnId,
      priority: input.priority,
      enqueuedAt: this.now(),
      seq: ++this.enqueueSeq,
      cancelled: false,
      execute: (signal) => this.runTurn(input, signal),
    };

    this.queue.push(task);
    this.queue.sort((a, b) => {
      const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (pr !== 0) return pr;
      if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt;
      return a.seq - b.seq;
    });
    this.pumpQueue();
  }

  private pumpQueue(): void {
    if (this.closed) return;
    const defaults = this.registry.getDefaults();
    const maxHost = Math.max(2, defaults.maxHostPetSlots);
    const reservedP0 = Math.min(maxHost - 1, Math.max(1, defaults.reservedForegroundSlots));
    const maxBackground = maxHost - reservedP0;

    let idx = 0;
    while (idx < this.queue.length) {
      if (this.activeTotal >= maxHost) break;
      const task = this.queue[idx];
      if (!task) break;
      if (task.cancelled) {
        this.queue.splice(idx, 1);
        continue;
      }

      const isP0 = task.priority === "P0";
      if (!isP0 && this.activeBackground >= maxBackground) {
        idx++;
        continue;
      }
      if (task.role === "main" && this.activeMainByPet.has(task.petId)) {
        idx++;
        continue;
      }
      if (task.role === "worker" && task.workerId && this.activeWorkersById.has(task.workerId)) {
        idx++;
        continue;
      }
      if (task.role === "delegate" && task.delegationId && this.activeDelegatesById.has(task.delegationId)) {
        idx++;
        continue;
      }

      this.queue.splice(idx, 1);
      this.activeTotal += 1;
      if (!isP0) this.activeBackground += 1;
      if (task.role === "main") this.activeMainByPet.add(task.petId);
      if (task.role === "worker" && task.workerId) this.activeWorkersById.add(task.workerId);
      if (task.role === "delegate" && task.delegationId) this.activeDelegatesById.add(task.delegationId);

      const abortController = new AbortController();
      void task
        .execute(abortController.signal)
        .catch((err) => {
          console.error("[pet-dispatcher] turn execution error:", err);
        })
        .finally(() => {
          this.activeTotal = Math.max(0, this.activeTotal - 1);
          if (!isP0) this.activeBackground = Math.max(0, this.activeBackground - 1);
          if (task.role === "main") this.activeMainByPet.delete(task.petId);
          if (task.role === "worker" && task.workerId) this.activeWorkersById.delete(task.workerId);
          if (task.role === "delegate" && task.delegationId) this.activeDelegatesById.delete(task.delegationId);
          this.pumpQueue();
        });
    }
  }

  private async runTurn(
    input: {
      petId: string;
      role: "main" | "worker" | "delegate";
      workerId?: string;
      delegationId?: string;
      delegationDir?: string | null;
      triggerId?: string | null;
      turnId: string;
      priority: PetPriority;
      sourceKind: PetTurnSourceKind;
      promptText: string;
      attachments: AttachmentRef[];
      delegationAttachments?: Array<{ name: string; mime: string; sizeBytes: number; sha256: string; path: string }>;
      untrustedSource: boolean;
      grantCap: "readonly_triage" | "standard";
      scratchRelDir?: string | null;
      triggerPayload?: Record<string, unknown> | null;
      workerOverride?: { executor?: ExecutorId | null; model?: string | null; effort?: string | null };
      onTurnDone?: (status: PetTurn["status"], error: string | null) => void;
    },
    signal: AbortSignal,
  ): Promise<void> {
    const { petId, role, workerId, delegationId, turnId } = input;
    const defaults = this.registry.getDefaults();
    let pet = this.registry.checkAvailability(petId, { throwIfUnavailable: false });

    const outDir = petTurnOutputDir(this.dataDir, petId, turnId);
    const attachDir = petTurnAttachmentsDir(this.dataDir, petId, turnId);
    const tracesDir = petTracesDir(this.dataDir, petId);
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    mkdirSync(tracesDir, { recursive: true, mode: 0o700 });
    if (input.delegationDir) {
      mkdirSync(input.delegationDir, { recursive: true, mode: 0o700 });
    }
    const traceFile = join(tracesDir, `${turnId}.jsonl`);

    const activeRuntime: ActiveTurnRuntime = {
      turnId,
      petId,
      role,
      ...(workerId ? { workerId } : {}),
      ...(delegationId ? { delegationId } : {}),
      ...(input.triggerId !== undefined ? { triggerId: input.triggerId } : {}),
      abortController: new AbortController(),
      session: null,
      sourceKind: input.sourceKind,
      priority: input.priority,
      grantCap: input.grantCap,
      untrustedSource: input.untrustedSource,
      outputDirectory: outDir,
      scratchRelDir: input.scratchRelDir ?? null,
      delegationDir: input.delegationDir ?? null,
      brief: role === "worker" || role === "delegate" ? input.promptText : null,
      attachments: input.attachments,
      triggerPayload: input.triggerPayload ?? null,
    };
    const onExternalAbort = () => activeRuntime.abortController.abort();
    signal.addEventListener("abort", onExternalAbort, { once: true });
    this.activeTurns.set(turnId, activeRuntime);

    this.turnContextCache.set(turnId, {
      petId,
      turnId,
      role,
      priority: input.priority,
      sourceKind: input.sourceKind,
      grantCap: input.grantCap,
      untrustedSource: input.untrustedSource,
      workspacePath: pet.workspacePath,
      workspaceRevision: pet.workspaceRevision,
      outputDirectory: outDir,
      scratchRelDir: input.scratchRelDir ?? null,
      workerId: workerId ?? null,
      delegationId: delegationId ?? null,
      delegationDir: input.delegationDir ?? null,
      brief: role === "worker" || role === "delegate" ? input.promptText : null,
      attachments: input.delegationAttachments ?? input.attachments,
      triggerPayload: input.triggerPayload ?? null,
    });

    let traceStream: WriteStream | null = null;
    if (pet.status === "workspace_unavailable" || pet.status === "archived" || pet.status === "paused") {
      const ts = this.now();
      const errMsg = pet.workspaceUnavailableReason ?? `Pet is ${pet.status}`;
      this.finalizeTurnRecord(turnId, {
        status: "failed",
        error: errMsg,
        endedAt: ts,
        toolCount: 0,
      });
      this.cleanupTurnTempDirs(outDir, attachDir);
      this.activeTurns.delete(turnId);
      this.turnContextCache.delete(turnId);
      signal.removeEventListener("abort", onExternalAbort);
      input.onTurnDone?.("failed", errMsg);
      if (role === "delegate" && delegationId) {
        this.onDelegateTurnFinished?.(delegationId, "failed", errMsg);
      }
      return;
    }

    this.emitPhase(petId, turnId, "preparing");

    const warmMap =
      role === "main" ? this.warmMainSessions : role === "worker" ? this.warmWorkerSessions : this.warmDelegateSessions;
    const warmKey = role === "main" ? petId : role === "worker" ? (workerId ?? turnId) : (delegationId ?? turnId);
    let warm = warmMap.get(warmKey) ?? null;
    let markedMainStarting = false;
    let sessionResetReason: string | null = null;
    let sessionContinuity: PetSessionContinuity = warm ? "warm_reused" : "fresh";
    let toolCount = 0;
    let turnStatus: PetTurn["status"] = "completed";
    let turnError: string | null = null;
    let activePlan: PetPlanStep[] = [];
    let activeToolTitle: string | null = null;
    let thoughtStartedAt: number | null = null;
    let thoughtDurationMs = 0;
    let lastEventAt = this.now();

    try {
      const synced = this.sync.syncWorkspace(pet, defaults);
      const workspaceRevisionChanged = synced.workspaceRevision !== pet.workspaceRevision;
      if (workspaceRevisionChanged) {
        pet = {
          ...pet,
          workspaceRevision: synced.workspaceRevision,
          nativeRef: null,
          nativeSessionConfigHash: null,
          updatedAt: this.now(),
        };
        this.repo.write(() => this.repo.savePet(pet));
        if (!warm) {
          sessionResetReason = "workspace_revision_changed";
        }
      }

      const resolved = resolvePetExecution({
        defaults,
        pet,
        role,
        executors: this.executors,
        ...(input.workerOverride ? { override: input.workerOverride } : {}),
      });
      const adapter = this.executors.adapter(resolved.executor);
      if (!adapter) {
        throw new CommandError("executor_not_ready", `Executor adapter not found: ${resolved.executor}`);
      }

      const allowPetMcp = role === "main" && !input.untrustedSource && input.grantCap === "standard";
      const petReadOnly =
        resolved.permissionMode === "read-only" || input.untrustedSource || input.grantCap === "readonly_triage";
      const petLibrary = this.buildPetLibraryLaunch(pet, {
        role,
        executor: resolved.executor,
        readOnly: petReadOnly,
        allowPetMcp,
      });
      const configHash = allowPetMcp
        ? this.computeMainSessionConfigHash(resolved, synced.workspaceRevision, petLibrary.digest)
        : null;

      // Check warm session compatibility & workspaceRevision continuity
      if (warm) {
        if (warm.idleTimer) {
          clearTimeout(warm.idleTimer);
          warm.idleTimer = null;
        }
        if (warm.executor !== resolved.executor) {
          sessionResetReason = "executor_changed";
          await this.closeWarmSession(warm, sessionResetReason);
          warmMap.delete(warmKey);
          warm = null;
        } else if (warm.workspaceRevision !== synced.workspaceRevision) {
          sessionResetReason = "workspace_revision_changed";
          await this.closeWarmSession(warm, sessionResetReason);
          warmMap.delete(warmKey);
          warm = null;
        } else if (warm.mcpDigest !== petLibrary.digest) {
          sessionResetReason = "library_changed";
          await this.closeWarmSession(warm, sessionResetReason);
          warmMap.delete(warmKey);
          warm = null;
        } else if (warm.untrustedSource !== input.untrustedSource || warm.grantCap !== input.grantCap) {
          sessionResetReason = "trust_boundary_changed";
          await this.closeWarmSession(warm, sessionResetReason);
          warmMap.delete(warmKey);
          warm = null;
        } else if (warm.model !== resolved.model || warm.effort !== resolved.effort || warm.fast !== resolved.fast) {
          const prevSel: ModelSelection = { model: warm.model, effort: warm.effort, fast: warm.fast };
          const nextSel: ModelSelection = { model: resolved.model, effort: resolved.effort, fast: resolved.fast };
          const configured = warm.session.configureModel
            ? await warm.session.configureModel(nextSel, prevSel).catch(() => false)
            : false;
          if (!configured) {
            sessionResetReason = "model_changed";
            await this.closeWarmSession(warm, sessionResetReason);
            warmMap.delete(warmKey);
            warm = null;
          } else {
            warm.model = resolved.model;
            warm.effort = resolved.effort;
            warm.fast = resolved.fast;
          }
        }
      }

      if (warm && warm.permissionMode !== resolved.permissionMode) {
        const applied = warm.session.setPermissionMode
          ? await warm.session.setPermissionMode(resolved.permissionMode).catch(() => false)
          : false;
        if (applied === false) {
          sessionResetReason = "permission_changed";
          await this.closeWarmSession(warm, sessionResetReason);
          warmMap.delete(warmKey);
          warm = null;
        } else {
          warm.permissionMode = resolved.permissionMode;
        }
      }

      // Issue or rebind short-lived PetTokenPrincipal
      let sessionTokenEnv: Record<string, string> | undefined;
      if (warm) {
        const rebound = this.agentAccess.rebindPetTurn(warm.tokenTurnId, {
          petId,
          turnId,
          role,
          ...(workerId ? { workerId } : {}),
          ...(delegationId ? { delegationId } : {}),
          grantCap: input.grantCap,
          untrustedSource: input.untrustedSource,
          readOnly: resolved.permissionMode === "read-only",
          workspaceGrants: pet.workspaceGrants.map((g) => ({
            scopeKind: g.scopeKind,
            scopeId: g.scopeId,
            access: g.access,
          })),
          computerScope: pet.computerScope,
          allowCrossHostDelegation: defaults.allowCrossHostDelegation,
        });
        if (!rebound) {
          sessionResetReason = sessionResetReason ?? "token_expired";
          await this.closeWarmSession(warm, sessionResetReason);
          warmMap.delete(warmKey);
          warm = null;
        } else {
          warm.tokenTurnId = turnId;
          sessionContinuity = "warm_reused";
        }
      }

      if (!warm) {
        const issued = this.agentAccess.issuePetToken({
          petId,
          turnId,
          role,
          ...(workerId ? { workerId } : {}),
          ...(delegationId ? { delegationId } : {}),
          grantCap: input.grantCap,
          untrustedSource: input.untrustedSource,
          readOnly: resolved.permissionMode === "read-only",
          workspaceGrants: pet.workspaceGrants.map((g) => ({
            scopeKind: g.scopeKind,
            scopeId: g.scopeId,
            access: g.access,
          })),
          computerScope: pet.computerScope,
          allowCrossHostDelegation: defaults.allowCrossHostDelegation,
        });
        sessionTokenEnv = this.agentAccess.envForPetTurn(issued.principal, issued.token, {
          outputDir: outDir,
          scratchRelDir: input.scratchRelDir ?? null,
        });

        const launchAuth = this.authResolver.resolveForTarget({ workspaceId: "", executor: resolved.executor }, null);
        const mergedEnv: Record<string, string> = {
          ...launchAuth.env,
          ...sessionTokenEnv,
        };
        const startOpts: StartOptions = {
          cwd: role === "delegate" && input.delegationDir ? input.delegationDir : pet.workspacePath,
          model: resolved.model,
          effort: resolved.effort,
          ...(resolved.fast ? { fast: true } : {}),
          permissionMode: resolved.permissionMode,
          ...(petLibrary.library ? { library: petLibrary.library } : {}),
          env: mergedEnv,
          ...(launchAuth.extraArgs.length ? { extraArgs: launchAuth.extraArgs } : {}),
          ...(launchAuth.binaryOverride ? { binaryOverride: launchAuth.binaryOverride } : {}),
        };

        if (role === "main") {
          this.updatePetNativeState(petId, "starting");
          markedMainStarting = true;
        }
        let session: AgentSession;
        const canResumeNative =
          allowPetMcp &&
          !sessionResetReason &&
          pet.nativeRef != null &&
          pet.nativeRef.executor === resolved.executor &&
          pet.nativeSessionConfigHash === configHash &&
          typeof adapter.resume === "function" &&
          adapter.capabilities().resume !== false;

        if (canResumeNative && pet.nativeRef) {
          try {
            session = await adapter.resume(pet.nativeRef, startOpts);
            sessionContinuity = "resumed";
          } catch (resumeErr) {
            console.warn("[pet-dispatcher] native session resume failed, falling back to fresh session:", resumeErr);
            sessionResetReason = "resume_failed";
            sessionContinuity = "reset_fallback";
            session = await adapter.start(startOpts);
          }
        } else {
          sessionContinuity = "fresh";
          session = await adapter.start(startOpts);
        }

        const initialNativeRef = session.nativeRef();
        warm = {
          petId,
          role,
          session,
          executor: resolved.executor,
          model: resolved.model,
          effort: resolved.effort,
          fast: resolved.fast,
          permissionMode: resolved.permissionMode,
          workspaceRevision: synced.workspaceRevision,
          mcpDigest: petLibrary.digest,
          untrustedSource: input.untrustedSource,
          grantCap: input.grantCap,
          nativeRef: initialNativeRef,
          tokenTurnId: turnId,
          idleTimer: null,
          busy: true,
          closing: false,
        };
        warmMap.set(warmKey, warm);
        if (role === "main") {
          this.updatePetNativeState(
            petId,
            "live",
            allowPetMcp ? { nativeRef: initialNativeRef, configHash } : undefined,
          );
          markedMainStarting = false;
        }
      } else {
        warm.busy = true;
        this.agentAccess.setPetTurnActive(turnId, true);
      }

      activeRuntime.session = warm.session;

      const startTs = this.now();
      lastEventAt = startTs;
      this.repo.write(() => {
        const existingTurn = this.repo.petTurn(turnId);
        if (existingTurn) {
          this.repo.savePetTurn({
            ...existingTurn,
            status: "running",
            executor: resolved.executor,
            model: resolved.model,
            nativeSessionId: warm?.nativeRef?.nativeId ?? null,
            sessionResetReason,
            sessionContinuity,
            workspaceRevision: synced.workspaceRevision,
            lastEventAt: startTs,
            startedAt: startTs,
          });
        }
        if (role === "worker" && workerId) {
          const w = this.repo.petWorker(workerId);
          if (w) {
            this.repo.savePetWorker({ ...w, status: "running", updatedAt: startTs });
          }
        }
      });

      // Discover native skills if supported by adapter (M1C)
      const knownSkillNames = new Set<string>(
        this.sync.getCapabilityStatus(pet, defaults).discoveredSkills.map((s) => s.name),
      );
      if (typeof warm.session.listDiscoveredSkills === "function") {
        await warm.session
          .listDiscoveredSkills()
          .then((skills) => {
            if (skills.length > 0) {
              this.sync.recordLiveDiscoveredSkills(petId, resolved.executor, skills);
              for (const s of skills) knownSkillNames.add(s.name);
            }
          })
          .catch(() => {});
      }

      this.emitPhase(petId, turnId, "thinking", { startedAt: startTs, lastEventAt: startTs });

      // Raw prompt pass-through (zero prompt assembly!)
      const resolvedAttachments = this.resolveTurnAttachments(input.attachments);
      const turnInput: TurnInput = {
        text: input.promptText,
        mentions: [],
        ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
      };

      const iterator = warm.session.events()[Symbol.asyncIterator]();
      await warm.session.send(turnInput);

      // Delta coalescing (16ms) + ToolOutputSpill (> 40 KiB) -> trace .jsonl + live SSE trace entries
      let pendingDeltaKind: "text.delta" | "reasoning.delta" | null = null;
      let pendingDeltaKey = "";
      let pendingDeltaText = "";
      let deltaFlushTimer: ReturnType<typeof setTimeout> | null = null;
      const activeToolSpills = new Map<
        string,
        { spill: ToolOutputSpill | null; total: number; buffer: string; toolKind?: string; title?: string }
      >();
      let spillSeq = 0;
      let traceSeq = 0;

      const openTraceStream = () => {
        if (!traceStream) {
          traceStream = createWriteStream(traceFile, { flags: "a", encoding: "utf8" });
          traceStream.on("error", () => {
            // ignore trace write error
          });
        }
        return traceStream;
      };
      const closeTraceStream = async () => {
        const stream = traceStream;
        traceStream = null;
        if (!stream || stream.destroyed) return;
        await new Promise<void>((resolve) => {
          stream.once("finish", () => resolve());
          stream.once("error", () => resolve());
          stream.once("close", () => resolve());
          stream.end();
        });
      };
      const appendTraceLine = (entry: Record<string, unknown>) => {
        const at = this.now();
        lastEventAt = at;
        try {
          openTraceStream().write(`${JSON.stringify({ ts: at, ...entry })}\n`);
        } catch {
          // ignore trace write error
        }
        const kind = String(entry.type ?? "event");
        const rawSummary =
          typeof entry.title === "string"
            ? entry.title
            : typeof entry.message === "string"
              ? entry.message
              : typeof entry.text === "string"
                ? entry.text
                : typeof entry.delta === "string"
                  ? entry.delta
                  : undefined;
        const summary = rawSummary ? rawSummary.slice(0, 380) : undefined;
        const traceEntry: PetTraceEntry = {
          seq: traceSeq++,
          at,
          kind,
          ...(summary ? { summary } : {}),
          data: entry,
        };
        this.emitTraceDelta(petId, turnId, traceEntry);
      };

      const finishReasoningSpan = () => {
        if (thoughtStartedAt !== null) {
          thoughtDurationMs += Math.max(0, this.now() - thoughtStartedAt);
          thoughtStartedAt = null;
        }
      };

      const flushCoalescedDelta = () => {
        if (deltaFlushTimer) {
          clearTimeout(deltaFlushTimer);
          deltaFlushTimer = null;
        }
        if (pendingDeltaKind && pendingDeltaText) {
          appendTraceLine({ type: pendingDeltaKind, key: pendingDeltaKey, delta: pendingDeltaText });
          pendingDeltaKind = null;
          pendingDeltaKey = "";
          pendingDeltaText = "";
        }
      };

      const queueDelta = (kind: "text.delta" | "reasoning.delta", key: string, delta: string) => {
        if (kind === "reasoning.delta" && thoughtStartedAt === null) {
          thoughtStartedAt = this.now();
        } else if (kind === "text.delta") {
          finishReasoningSpan();
        }
        if (pendingDeltaKind === kind && pendingDeltaKey === key) {
          pendingDeltaText += delta;
        } else {
          flushCoalescedDelta();
          pendingDeltaKind = kind;
          pendingDeltaKey = key;
          pendingDeltaText = delta;
        }
        deltaFlushTimer ??= setTimeout(flushCoalescedDelta, DELTA_COALESCE_MS);
      };

      while (true) {
        if (activeRuntime.abortController.signal.aborted) {
          turnStatus = "cancelled";
          break;
        }
        const step = await iterator.next();
        if (step.done) {
          if (turnStatus === "completed" && !activeRuntime.abortController.signal.aborted) {
            // Session stream ended cleanly or crashed before turn.done
            turnStatus = "unknown";
            turnError = "Session stream closed before turn completed";
          }
          break;
        }
        const ev: AgentEvent = step.value;
        lastEventAt = this.now();
        if (ev.type === "session.ref") {
          warm.nativeRef = ev.ref;
          if (allowPetMcp) {
            this.persistPetNativeRef(petId, ev.ref, configHash);
          }
          continue;
        }
        if (ev.type === "commands.updated") {
          const discovered: SkillDiscoveryEntry[] = ev.commands
            .filter((c) => c.source === "agent_skill" || c.source === "library_skill")
            .map((c) => ({
              name: c.name,
              nativePath: c.nativePath ?? null,
              scope: c.scope ?? null,
              enabled: true,
            }));
          if (discovered.length > 0) {
            this.sync.recordLiveDiscoveredSkills(petId, resolved.executor, discovered);
          }
          continue;
        }
        if (ev.type === "plan.updated") {
          activePlan = ev.entries.slice(0, 64).map((e) => ({ label: e.text.slice(0, 240), status: e.status }));
          this.emitPhase(petId, turnId, activeToolTitle ? "working" : "thinking", {
            toolTitle: activeToolTitle,
            plan: activePlan,
            thoughtDurationMs: thoughtDurationMs + (thoughtStartedAt ? Math.max(0, this.now() - thoughtStartedAt) : 0),
            lastEventAt,
          });
          appendTraceLine({ type: "plan.updated", entries: activePlan });
          continue;
        }
        if (ev.type === "permission.requested") {
          finishReasoningSpan();
          flushCoalescedDelta();
          await closeTraceStream();
          const autoAllow = resolved.permissionMode === "full" || resolved.permissionMode === "auto";
          if (autoAllow) {
            const allowOpt =
              ev.options.find((o) => o.kind === "allow_once") ??
              ev.options.find((o) => o.kind === "allow_always") ??
              ev.options[0];
            if (allowOpt) {
              await warm.session.answer(ev.requestId, { kind: "permission", optionId: allowOpt.id }).catch(() => {});
            }
            appendTraceLine({
              type: "permission.auto_allowed",
              requestId: ev.requestId,
              title: ev.title,
              detail: ev.detail,
            });
            continue;
          }

          const title = (ev.title ?? "Permission required").trim() || "Permission required";
          const options = ev.options ?? [];
          const risk =
            ev.riskView ??
            classifyApprovalRisk({
              title,
              detail: ev.detail,
            });
          const perm: PetPendingPermission = {
            requestId: ev.requestId,
            petId,
            turnId,
            action: title.slice(0, 240),
            detail: ev.detail ? ev.detail.slice(0, 16_000) : null,
            toolName: ev.toolCallId ? ev.toolCallId.slice(0, 240) : null,
            command: risk.command ? risk.command.slice(0, 16_000) : null,
            risk,
            allowAlways: options.some((o) => o.kind === "allow_always"),
            createdAt: this.now(),
          };
          this.pendingPermissions.set(ev.requestId, {
            permission: perm,
            session: warm.session,
            options,
          });
          this.repo.write(() => {
            this.repo.petPermissionUpserted(perm);
          });
          this.emitPhase(petId, turnId, "waiting", {
            detail: perm.action,
            toolTitle: perm.action,
            plan: activePlan,
            thoughtDurationMs,
            lastEventAt,
          });
          appendTraceLine({
            type: "permission.requested",
            requestId: ev.requestId,
            title: ev.title,
            detail: ev.detail,
            riskTier: risk.riskTier,
          });
          continue;
        }
        if (ev.type === "request.cancelled") {
          const existing = this.pendingPermissions.get(ev.requestId);
          if (existing) {
            this.pendingPermissions.delete(ev.requestId);
            this.repo.write(() => {
              this.repo.petPermissionResolved(
                existing.permission.petId,
                existing.permission.turnId,
                ev.requestId,
                "cancelled",
              );
            });
          }
          appendTraceLine({ type: "request.cancelled", requestId: ev.requestId });
          continue;
        }
        if (ev.type === "question.requested") {
          // Pet Mode never blocks on native interactive questions; redirect to `ramulus pet publish --intent question`.
          const answers: Record<string, string[]> = {};
          for (const q of ev.questions) {
            answers[q.id] = [
              "Do not block on native interactive questions in Pet Mode. Publish your question to the user via `ramulus pet publish --intent question` with `--choice` options instead.",
            ];
          }
          await warm.session.answer(ev.requestId, { kind: "question", answers }).catch(() => {});
          appendTraceLine({
            type: "question.redirected",
            requestId: ev.requestId,
            count: ev.questions.length,
          });
          continue;
        }
        if (ev.type === "text.delta" || ev.type === "reasoning.delta") {
          queueDelta(ev.type, ev.key, ev.delta);
          continue;
        }
        flushCoalescedDelta();
        await closeTraceStream();

        if (ev.type === "tool.started") {
          finishReasoningSpan();
          toolCount += 1;
          activeToolTitle = ev.title ? ev.title.slice(0, 160) : null;
          const phaseKind = ev.toolKind === "read" || ev.toolKind === "search" ? "reading_memory" : "working";
          this.emitPhase(petId, turnId, phaseKind, {
            toolTitle: activeToolTitle,
            toolKind: ev.toolKind ?? null,
            plan: activePlan,
            thoughtDurationMs,
            lastEventAt,
          });
          const toolText = `${ev.title ?? ""} ${JSON.stringify(ev.input ?? "")}`.toLowerCase();
          for (const skillName of knownSkillNames) {
            const lower = skillName.toLowerCase();
            if (
              toolText.includes(`/${lower}`) ||
              toolText.includes(`$${lower}`) ||
              toolText.includes(`"${lower}"`) ||
              toolText.includes(`skill:${lower}`) ||
              toolText.includes(`skill ${lower}`)
            ) {
              this.sync.recordSkillUsed(petId, skillName, turnId);
            }
          }
          let inputPreview: unknown;
          if (ev.input !== undefined) {
            try {
              const rawInput = typeof ev.input === "string" ? ev.input : JSON.stringify(ev.input);
              inputPreview = rawInput.length > 4096 ? `${rawInput.slice(0, 4096)}…` : ev.input;
            } catch {
              inputPreview = String(ev.input).slice(0, 4096);
            }
          }
          activeToolSpills.set(ev.callId, {
            spill: null,
            total: 0,
            buffer: "",
            ...(ev.toolKind ? { toolKind: ev.toolKind } : {}),
            ...(ev.title ? { title: ev.title } : {}),
          });
          appendTraceLine({
            type: "tool.started",
            callId: ev.callId,
            toolKind: ev.toolKind,
            title: ev.title,
            ...(inputPreview !== undefined ? { input: inputPreview } : {}),
          });
          continue;
        }

        if (ev.type === "tool.updated") {
          if (ev.title) {
            activeToolTitle = ev.title.slice(0, 160);
            this.emitPhase(petId, turnId, "working", {
              toolTitle: activeToolTitle,
              plan: activePlan,
              thoughtDurationMs,
              lastEventAt,
            });
          }
          if (ev.outputDelta) {
            const st = activeToolSpills.get(ev.callId) ?? { spill: null, total: 0, buffer: "" };
            const deltaBytes = Buffer.byteLength(ev.outputDelta, "utf8");
            st.total += deltaBytes;
            if (st.spill) {
              await st.spill.append(ev.outputDelta);
            } else if (st.total > INLINE_TOOL_OUTPUT_MAX_BYTES) {
              spillSeq += 1;
              const spillFile = join(tracesDir, `spill-${turnId}-${spillSeq}.log`);
              st.spill = new ToolOutputSpill({ dir: tracesDir, filePath: spillFile });
              await st.spill.append(st.buffer);
              await st.spill.append(ev.outputDelta);
              st.buffer = "";
            } else {
              st.buffer += ev.outputDelta;
            }
            activeToolSpills.set(ev.callId, st);
          }
          continue;
        }

        if (ev.type === "tool.done") {
          const st = activeToolSpills.get(ev.callId);
          activeToolSpills.delete(ev.callId);
          activeToolTitle = null;
          let loggedOutput = ev.output ?? "";
          let spilledPath: string | null = null;
          if (st?.spill) {
            if (ev.output && Buffer.byteLength(ev.output, "utf8") > st.spill.totalBytes) {
              await st.spill.append(Buffer.from(ev.output).subarray(st.spill.totalBytes));
            }
            await st.spill.finish();
            loggedOutput = st.spill.preview();
            spilledPath = `traces/spill-${turnId}-${spillSeq}.log`;
          } else if (Buffer.byteLength(loggedOutput, "utf8") > INLINE_TOOL_OUTPUT_MAX_BYTES) {
            spillSeq += 1;
            const spillFile = join(tracesDir, `spill-${turnId}-${spillSeq}.log`);
            const spill = new ToolOutputSpill({
              dir: tracesDir,
              filePath: spillFile,
            });
            await spill.append(loggedOutput);
            await spill.finish();
            loggedOutput = spill.preview();
            spilledPath = `traces/spill-${turnId}-${spillSeq}.log`;
          }
          appendTraceLine({
            type: "tool.done",
            callId: ev.callId,
            ...(st?.toolKind ? { toolKind: st.toolKind } : {}),
            ...(st?.title ? { title: st.title } : {}),
            status: ev.status,
            exitCode: ev.exitCode,
            output: loggedOutput,
            ...(spilledPath ? { spillRelPath: spilledPath } : {}),
          });
          this.emitPhase(petId, turnId, "thinking", {
            toolTitle: null,
            plan: activePlan,
            thoughtDurationMs,
            lastEventAt,
          });
          continue;
        }

        if (ev.type === "text.done" || ev.type === "reasoning.done") {
          if (ev.type === "reasoning.done") finishReasoningSpan();
          appendTraceLine({ type: ev.type, key: ev.key, text: ev.text });
          continue;
        }

        if (ev.type === "usage") {
          appendTraceLine({
            type: "usage",
            ...(ev.scope ? { scope: ev.scope } : {}),
            inputTokens: ev.inputTokens,
            outputTokens: ev.outputTokens,
            ...(typeof ev.cacheReadTokens === "number" && ev.cacheReadTokens > 0
              ? { cacheReadTokens: ev.cacheReadTokens }
              : {}),
            ...(typeof ev.cacheWriteTokens === "number" && ev.cacheWriteTokens > 0
              ? { cacheWriteTokens: ev.cacheWriteTokens }
              : {}),
            ...(typeof ev.reasoningTokens === "number" && ev.reasoningTokens > 0
              ? { reasoningTokens: ev.reasoningTokens }
              : {}),
            ...(typeof ev.contextTokens === "number" && ev.contextTokens > 0
              ? { contextTokens: ev.contextTokens }
              : {}),
            ...(typeof ev.contextWindow === "number" && ev.contextWindow > 0
              ? { contextWindow: ev.contextWindow }
              : {}),
            costUsd: ev.costUsd ?? null,
          });
          continue;
        }

        if (ev.type === "status.notice") {
          appendTraceLine({
            type: "status.notice",
            level: ev.level,
            ...(ev.title ? { title: ev.title } : {}),
            message: ev.message,
            ...(ev.code ? { code: ev.code } : {}),
            ...(ev.attempt ? { attempt: ev.attempt, maxAttempts: ev.maxAttempts ?? null } : {}),
          });
          continue;
        }

        if (ev.type === "error") {
          finishReasoningSpan();
          appendTraceLine({
            type: "error",
            code: ev.code,
            message: ev.message,
            ...(ev.nativeCode ? { nativeCode: ev.nativeCode } : {}),
            ...(ev.detail ? { detail: ev.detail } : {}),
            ...(ev.retryAfterSec !== undefined && ev.retryAfterSec !== null ? { retryAfterSec: ev.retryAfterSec } : {}),
          });
          turnStatus = ev.code === "transport_lost" ? "unknown" : "failed";
          turnError = ev.message;
          break;
        }

        if (ev.type === "turn.done") {
          finishReasoningSpan();
          appendTraceLine({ type: "turn.done", status: ev.status, message: ev.message });
          turnStatus = ev.status === "completed" ? "completed" : ev.status === "interrupted" ? "cancelled" : "failed";
          turnError = ev.status === "failed" ? (ev.message ?? "Turn failed") : null;
          break;
        }
      }

      finishReasoningSpan();
      flushCoalescedDelta();
      await closeTraceStream();

      // Persist latest nativeRef on standard main session completion for cross-idle & cross-restart resume
      if (allowPetMcp && warm.nativeRef) {
        this.persistPetNativeRef(petId, warm.nativeRef, configHash);
      }

      // Re-probe discovered skills post-turn
      if (typeof warm.session.listDiscoveredSkills === "function") {
        await warm.session
          .listDiscoveredSkills()
          .then((skills) => {
            if (skills.length > 0) {
              this.sync.recordLiveDiscoveredSkills(petId, resolved.executor, skills);
            }
          })
          .catch(() => {});
      }
    } catch (err) {
      turnStatus = "failed";
      turnError = err instanceof Error ? err.message : String(err);
      try {
        appendFileSync(traceFile, `${JSON.stringify({ ts: this.now(), type: "error", message: turnError })}\n`, "utf8");
      } catch {
        // ignore
      }
    } finally {
      this.resolvePermissionsForTurn(turnId, "cancelled");
      const remainingStream = traceStream as WriteStream | null;
      if (remainingStream && !remainingStream.destroyed) {
        remainingStream.end();
        traceStream = null;
      }
      signal.removeEventListener("abort", onExternalAbort);
      this.activeTurns.delete(turnId);
      this.turnContextCache.delete(turnId);
      this.cleanupTurnTempDirs(outDir, attachDir);

      // Mark warm session idle and schedule idleCloseMs teardown (or close immediately on error/abort)
      if (warm) {
        warm.busy = false;
        this.agentAccess.setPetTurnActive(turnId, false);
        if (turnStatus === "failed" || turnStatus === "unknown" || turnStatus === "cancelled" || this.closed) {
          await this.closeWarmSession(warm, turnStatus);
          warmMap.delete(warmKey);
        } else {
          const idleCloseMs = defaults.idleCloseMs;
          const capturedWarm = warm;
          warm.idleTimer = setTimeout(() => {
            if (warmMap.get(warmKey) === capturedWarm && !capturedWarm.busy) {
              warmMap.delete(warmKey);
              void this.closeWarmSession(capturedWarm, "idle_close");
            }
          }, idleCloseMs);
          warm.idleTimer.unref?.();
        }
      } else {
        this.agentAccess.revokePetTurn(turnId);
        if (markedMainStarting && !this.closed) {
          try {
            this.updatePetNativeState(petId, "dormant");
          } catch {
            // ignore if repo already closed or pet deleted
          }
        }
      }

      const endTs = this.now();
      this.finalizeTurnRecord(turnId, {
        status: turnStatus,
        error: turnError,
        endedAt: endTs,
        toolCount,
        plan: activePlan,
        thoughtDurationMs: thoughtDurationMs > 0 ? thoughtDurationMs : null,
        lastEventAt,
      });

      if (role === "worker" && workerId) {
        this.finalizeWorkerTurn(workerId, turnStatus, turnError, endTs);
      }
      if (role === "delegate" && delegationId) {
        this.onDelegateTurnFinished?.(delegationId, turnStatus, turnError);
      }
      input.onTurnDone?.(turnStatus, turnError);
    }
  }

  private finalizeTurnRecord(
    turnId: string,
    outcome: {
      status: PetTurn["status"];
      error: string | null;
      endedAt: number;
      toolCount: number;
      plan?: PetPlanStep[];
      thoughtDurationMs?: number | null;
      lastEventAt?: number | null;
    },
  ): void {
    this.repo.write(() => {
      const turn = this.repo.petTurn(turnId);
      if (!turn) return;
      const publicDelivery = turn.publicDelivery ?? "missing";
      const isFailedLike =
        outcome.status === "failed" ||
        outcome.status === "unknown" ||
        outcome.status === "cancelled" ||
        (publicDelivery === "missing" && (turn.sourceKind === "chat" || turn.sourceKind === "cli"));
      const classified = isFailedLike
        ? classifyPetFailure(outcome.error, { status: outcome.status, publicDelivery })
        : null;
      const updatedTurn: PetTurn = {
        ...turn,
        status: outcome.status,
        publicDelivery,
        toolCount: outcome.toolCount,
        activeTool: null,
        ...(outcome.plan ? { plan: outcome.plan } : {}),
        ...(outcome.thoughtDurationMs !== undefined ? { thoughtDurationMs: outcome.thoughtDurationMs } : {}),
        ...(outcome.lastEventAt !== undefined ? { lastEventAt: outcome.lastEventAt } : {}),
        error: outcome.error,
        failureCode: classified?.code ?? null,
        retryAt: classified?.retryAfterMs ? outcome.endedAt + classified.retryAfterMs : null,
        endedAt: outcome.endedAt,
      };
      this.repo.savePetTurn(updatedTurn);

      // Dual-plane enforcement: user-facing turns without explicit publish or silence record
      // publicDelivery: "missing" with a restrained system notice — NEVER leaking raw stdout!
      if (
        publicDelivery === "missing" &&
        (turn.sourceKind === "chat" || turn.sourceKind === "cli") &&
        outcome.status !== "cancelled"
      ) {
        const seq = this.repo.nextPetMessageSeq(turn.petId);
        const noticeText = outcome.error
          ? `Turn ended without a public reply (${outcome.error}).`
          : "Turn ended without a public reply.";
        const notice: PetPublicMessage = {
          messageId: newId("pmsg"),
          seq,
          petId: turn.petId,
          hostId: this.hostId,
          turnId: turn.turnId,
          role: "system",
          intent: "alert",
          mood: null,
          text: noticeText,
          sourceKind: "system",
          sourceLabel: null,
          matterId: null,
          urgency: "normal",
          choices: [],
          refs: [],
          artifacts: [],
          execSummary: {
            durationMs: Math.max(0, outcome.endedAt - (turn.startedAt ?? turn.queuedAt)),
            toolCount: outcome.toolCount,
            workerCount: 0,
            delegationCount: 0,
            publicDelivery: "missing",
          },
          clientCommandId: null,
          createdAt: outcome.endedAt,
        };
        this.repo.savePetMessage(notice);
      }
    });
  }

  private finalizeWorkerTurn(
    workerId: string,
    turnStatus: PetTurn["status"],
    turnError: string | null,
    endTs: number,
  ): void {
    const worker = this.repo.petWorker(workerId);
    if (!worker) return;
    if (worker.status === "stopped" || worker.status === "archived") return;

    const nextStatus: PetWorkerSession["status"] =
      turnStatus === "failed" || turnStatus === "unknown" ? "failed" : turnStatus === "cancelled" ? "stopped" : "idle";

    const updated: PetWorkerSession = {
      ...worker,
      status: nextStatus,
      ...(turnError ? { latestProgress: turnError } : {}),
      updatedAt: endTs,
      ...(nextStatus === "failed" || nextStatus === "stopped" ? { endedAt: endTs } : {}),
    };
    this.repo.write(() => this.repo.savePetWorker(updated));

    // If worker didn't already report via pet.worker.report, wake main session on failure/completion
    if (worker.reportSummary === null) {
      const summary =
        nextStatus === "failed"
          ? `Worker "${worker.title}" (${worker.workerId}) failed: ${turnError ?? "unknown error"}`
          : `Worker "${worker.title}" (${worker.workerId}) finished turn (scratch: ${worker.scratchRelDir}).`;
      this.schedulePrivateWake(worker.petId, summary);
    }
  }

  private updatePetNativeState(
    petId: string,
    state: PetInstanceConfig["nativeSessionState"],
    refPatch?: { nativeRef: NativeRef | null; configHash: string | null },
  ): void {
    const pet = this.repo.pet(petId);
    if (!pet) return;
    const sameState = pet.nativeSessionState === state;
    const sameRef =
      !refPatch ||
      ((pet.nativeRef?.nativeId ?? null) === (refPatch.nativeRef?.nativeId ?? null) &&
        (pet.nativeRef?.executor ?? null) === (refPatch.nativeRef?.executor ?? null) &&
        (pet.nativeSessionConfigHash ?? null) === (refPatch.configHash ?? null));
    if (sameState && sameRef) return;
    this.repo.write(() => {
      const latest = this.repo.pet(petId);
      if (!latest) return;
      this.repo.savePet({
        ...latest,
        nativeSessionState: state,
        ...(refPatch ? { nativeRef: refPatch.nativeRef, nativeSessionConfigHash: refPatch.configHash } : {}),
        updatedAt: this.now(),
      });
    });
  }

  private persistPetNativeRef(petId: string, ref: NativeRef, configHash: string | null): void {
    const pet = this.repo.pet(petId);
    if (!pet) return;
    if (
      (pet.nativeRef?.nativeId ?? null) === ref.nativeId &&
      (pet.nativeRef?.executor ?? null) === ref.executor &&
      (pet.nativeSessionConfigHash ?? null) === configHash
    ) {
      return;
    }
    this.repo.write(() => {
      const latest = this.repo.pet(petId);
      if (!latest) return;
      this.repo.savePet({
        ...latest,
        nativeRef: ref,
        nativeSessionConfigHash: configHash,
      });
    });
  }

  private async closeWarmSession(warm: WarmSessionEntry, _reason: string): Promise<void> {
    if (warm.closing) return;
    warm.closing = true;
    if (warm.idleTimer) {
      clearTimeout(warm.idleTimer);
      warm.idleTimer = null;
    }
    this.agentAccess.revokePetTurn(warm.tokenTurnId);
    try {
      await warm.session.close();
    } catch {
      // ignore session close errors during teardown
    }
    if (warm.role === "main" && !this.closed) {
      try {
        this.updatePetNativeState(warm.petId, "dormant");
      } catch {
        // ignore if repo already closed
      }
    }
  }

  private cleanupTurnTempDirs(outDir: string, attachDir: string): void {
    for (const dir of [outDir, attachDir]) {
      try {
        if (existsSync(dir)) {
          rmSync(dir, { recursive: true, force: true });
        }
      } catch {
        // ignore cleanup error
      }
    }
  }

  // ── Lifecycle & Query Helpers ──

  /**
   * Reconciles durable Pet runtime state on Host boot before new turns are dispatched:
   * resets stale in-memory native session states back to `dormant` (preserving persisted
   * `nativeRef` for cross-restart resume) and transitions orphaned queued/running turns
   * and workers left behind by a previous Host process.
   */
  recover(): void {
    const ts = this.now();
    this.repo.write(() => {
      for (const pet of this.repo.pets()) {
        if (
          pet.nativeSessionState === "starting" ||
          pet.nativeSessionState === "live" ||
          pet.nativeSessionState === "idle_closing"
        ) {
          this.repo.savePet(
            {
              ...pet,
              nativeSessionState: "dormant",
              updatedAt: ts,
            },
            { emit: false },
          );
        }
      }

      for (const turn of this.repo.runningPetTurns()) {
        this.repo.savePetTurn(
          {
            ...turn,
            status: "unknown",
            activeTool: null,
            error: turn.error ?? "Host restarted while this turn was in progress; outcome unknown",
            endedAt: turn.endedAt ?? ts,
          },
          { emit: false },
        );
      }

      for (const worker of this.repo.runningPetWorkers()) {
        this.repo.savePetWorker(
          {
            ...worker,
            status: "failed",
            latestProgress: worker.latestProgress ?? "Host restarted while this worker was running",
            endedAt: worker.endedAt ?? ts,
            updatedAt: ts,
          },
          { emit: false },
        );
      }
    });
  }

  invalidatePetSession(petId: string, reason: string): void {
    const warm = this.warmMainSessions.get(petId);
    if (warm) {
      this.warmMainSessions.delete(petId);
      void this.closeWarmSession(warm, reason);
    }
    this.updatePetNativeState(petId, "dormant");
  }

  teardownPet(petId: string): void {
    const pendingWake = this.pendingWakes.get(petId);
    if (pendingWake?.timer) clearTimeout(pendingWake.timer);
    this.pendingWakes.delete(petId);

    for (let i = this.queue.length - 1; i >= 0; i--) {
      const queued = this.queue[i];
      if (queued?.petId === petId) {
        queued.cancelled = true;
        this.queue.splice(i, 1);
      }
    }
    for (const active of this.activeTurns.values()) {
      if (active.petId === petId) {
        active.abortController.abort();
        void active.session?.cancel().catch(() => {});
      }
    }
    this.invalidatePetSession(petId, "pet_teardown");

    for (const [workerId, wWarm] of this.warmWorkerSessions.entries()) {
      const worker = this.repo.petWorker(workerId);
      if (!worker || worker.petId === petId) {
        this.warmWorkerSessions.delete(workerId);
        void this.closeWarmSession(wWarm, "pet_teardown");
      }
    }
    for (const [delId, dWarm] of this.warmDelegateSessions.entries()) {
      const del = this.repo.petDelegation(delId);
      if (!del || del.toPet.petId === petId || del.fromPet.petId === petId) {
        this.warmDelegateSessions.delete(delId);
        void this.closeWarmSession(dWarm, "pet_teardown");
      }
    }
    this.agentAccess.revokePetTokensForPet(petId);
  }

  getTurnContext(petId: string, principal: PetTokenPrincipal): Record<string, unknown> {
    if (principal.petId !== petId) {
      throw new CommandError("forbidden", "Pet token does not match requested petId");
    }
    const cached = this.turnContextCache.get(principal.turnId);
    if (cached) return cached;
    const pet = this.registry.requirePet(petId);
    const turn = this.repo.petTurn(principal.turnId);
    const worker = principal.workerId ? this.repo.petWorker(principal.workerId) : null;
    return {
      petId,
      turnId: principal.turnId,
      role: principal.role,
      priority: turn?.priority ?? "P0",
      sourceKind: turn?.sourceKind ?? "chat",
      grantCap: principal.grantCap ?? "standard",
      untrustedSource: principal.untrustedSource ?? false,
      workspacePath: pet.workspacePath,
      workspaceRevision: pet.workspaceRevision,
      outputDirectory: petTurnOutputDir(this.dataDir, petId, principal.turnId),
      scratchRelDir: worker?.scratchRelDir ?? null,
      workerId: principal.workerId ?? null,
      taskId: worker?.taskId ?? null,
      brief: worker?.brief ?? null,
      attachments: [],
      triggerPayload: null,
    };
  }

  readTurnTrace(
    petId: string,
    turnId: string,
    opts: { offset?: number; limit?: number; filter?: string } = {},
  ): { turnId: string; entries: unknown[]; total: number; hasMore: boolean } {
    this.registry.requirePet(petId);
    const turn = this.repo.petTurn(turnId);
    if (!turn || turn.petId !== petId) {
      throw new CommandError("not_found", `Pet turn not found: ${turnId}`);
    }
    const traceFile = join(petTracesDir(this.dataDir, petId), `${turnId}.jsonl`);
    if (!existsSync(traceFile)) {
      return { turnId, entries: [], total: 0, hasMore: false };
    }
    const lines = readFileSync(traceFile, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    let parsed: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // skip malformed line
      }
    }
    if (opts.filter) {
      const f = opts.filter.trim().toLowerCase();
      if (f) {
        parsed = parsed.filter((e) => {
          const type = String(e.type ?? e.kind ?? e.event ?? "").toLowerCase();
          if (f === "thinking" || f === "reasoning") {
            return type.includes("reason") || type.includes("think");
          }
          if (f === "tools" || f === "tool") {
            return type.includes("tool") || type.includes("cli") || type.includes("exec");
          }
          if (f === "errors" || f === "error") {
            const status = String(e.status ?? "").toLowerCase();
            return type.includes("err") || Boolean(e.error) || status === "failed" || status === "error";
          }
          if (f === "replies" || f === "reply" || f === "text") {
            return type.includes("text") || type.includes("publish");
          }
          const haystack = [
            type,
            e.title,
            e.tool,
            e.toolKind,
            e.text,
            e.delta,
            e.output,
            e.message,
            e.code,
            e.skill,
            typeof e.input === "string" ? e.input : e.input !== undefined ? JSON.stringify(e.input) : "",
          ]
            .filter((v) => v !== undefined && v !== null)
            .join(" ")
            .toLowerCase();
          return haystack.includes(f);
        });
      }
    }
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
    const limit = Math.min(500, Math.max(1, Math.trunc(opts.limit ?? 100)));
    const slice = parsed.slice(offset, offset + limit);
    return {
      turnId,
      entries: slice,
      total: parsed.length,
      hasMore: offset + slice.length < parsed.length,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const wake of this.pendingWakes.values()) {
      if (wake.timer) clearTimeout(wake.timer);
    }
    this.pendingWakes.clear();

    for (const task of this.queue.splice(0)) {
      task.cancelled = true;
    }
    for (const active of this.activeTurns.values()) {
      active.abortController.abort();
      void active.session?.cancel().catch(() => {});
    }

    const closes: Promise<void>[] = [];
    for (const warm of this.warmMainSessions.values()) {
      closes.push(this.closeWarmSession(warm, "host_close"));
    }
    this.warmMainSessions.clear();
    for (const warm of this.warmWorkerSessions.values()) {
      closes.push(this.closeWarmSession(warm, "host_close"));
    }
    this.warmWorkerSessions.clear();
    for (const warm of this.warmDelegateSessions.values()) {
      closes.push(this.closeWarmSession(warm, "host_close"));
    }
    this.warmDelegateSessions.clear();
    await Promise.allSettled(closes);
  }
}
