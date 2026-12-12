// Dual-plane publication (pet.publish with opId idempotency & 409 command_conflict,
// immutable artifact storage, pet.turn.silence, pet.choice.answer), Matters CRUD + MATTER.md,
// and Stage 1 pet.worker.report handling.
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type {
  CommandOf,
  PetArtifact,
  PetMatter,
  PetPublicMessage,
  PetTokenPrincipal,
  PetTurn,
  PetWorkerSession,
} from "@ramulus/core";
import { parseMatterMd, renderMatterMd, sanitizePetSlug } from "@ramulus/pet";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { PetRegistryService } from "./registry.ts";
import {
  assertPetPathContained,
  atomicWriteText,
  isPathInside,
  petArtifactsDir,
  petTurnOutputDir,
} from "./workspace-sync.ts";

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

function hashPayload(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function mapTurnSourceToMessageSource(sourceKind: PetTurn["sourceKind"] | undefined): PetPublicMessage["sourceKind"] {
  switch (sourceKind) {
    case "cli":
      return "cli";
    case "schedule":
      return "schedule";
    case "internal_wake":
      return "worker_wake";
    case "ramulus_event":
    case "filesystem":
    case "webhook":
    case "mcp":
      return "trigger";
    default:
      return "chat";
  }
}

function safeArtifactFilename(name: string): string {
  const clean = basename(name)
    .replace(/[/\\:\0<>|"?*]/g, "_")
    .trim();
  return clean || "artifact.bin";
}

export interface PublicationCallbacks {
  onWorkerReported?: (worker: PetWorkerSession) => void;
  onChoiceAnswered?: (petId: string, text: string, matterId: string | null) => Promise<void> | void;
  onMessagePublished?: (message: PetPublicMessage) => Promise<void> | void;
}

export class PetPublicationService {
  private readonly repo: CommandStore;
  private readonly registry: PetRegistryService;
  private readonly hostId: string;
  private readonly dataDir: string;
  private readonly now: () => number;
  private callbacks: PublicationCallbacks = {};

  constructor(options: {
    repo: CommandStore;
    registry: PetRegistryService;
    hostId: string;
    dataDir: string;
    now?: () => number;
  }) {
    this.repo = options.repo;
    this.registry = options.registry;
    this.hostId = options.hostId;
    this.dataDir = options.dataDir;
    this.now = options.now ?? Date.now;
  }

  attachCallbacks(callbacks: PublicationCallbacks): void {
    this.callbacks = callbacks;
  }

  private requireMainPrincipal(
    principal: PetTokenPrincipal | null | undefined,
    petId: string,
    turnId?: string | null,
  ): PetTokenPrincipal {
    if (!principal) {
      throw new CommandError("forbidden", "This operation requires an authenticated Pet turn token");
    }
    if (principal.role !== "main") {
      throw new CommandError("forbidden", `Pet ${principal.role} sessions cannot publish to the public stream`);
    }
    if (principal.petId !== petId) {
      throw new CommandError("forbidden", "Pet token cannot act on a different Pet");
    }
    if (turnId && turnId !== principal.turnId) {
      throw new CommandError("forbidden", "Pet token cannot act on a different turn");
    }
    return principal;
  }

  publish(cmd: CommandOf<"pet.publish">, principal: PetTokenPrincipal | null | undefined): Record<string, string> {
    const verified = this.requireMainPrincipal(principal, cmd.petId, cmd.turnId);
    const petId = verified.petId;
    const turnId = verified.turnId;
    const pet = this.registry.requirePet(petId);

    const payloadHash = hashPayload({
      intent: cmd.intent,
      text: cmd.text,
      mood: cmd.mood ?? null,
      artifacts: cmd.artifacts ?? [],
      refs: cmd.refs ?? [],
      choices: cmd.choices ?? [],
      matterId: cmd.matterId ?? null,
      urgency: cmd.urgency,
    });

    const existingOp = this.repo.petPublishOp(petId, cmd.opId);
    if (existingOp) {
      if (existingOp.payloadHash !== payloadHash) {
        throw new CommandError(
          "command_conflict",
          `Publish opId "${cmd.opId}" was already used with a different payload`,
        );
      }
      return {
        messageId: existingOp.messageId,
        seq: String(existingOp.data.seq ?? ""),
        opId: cmd.opId,
        deduplicated: "true",
      };
    }

    if (cmd.matterId) {
      const matter = this.repo.petMatter(cmd.matterId);
      if (!matter || matter.petId !== petId) {
        throw new CommandError("not_found", `Matter not found: ${cmd.matterId}`);
      }
    }

    const ts = this.now();
    this.repo.delta({
      type: "pet.phase",
      petId,
      turnId,
      phase: "publishing",
      startedAt: ts,
    });

    const messageId = newId("pmsg");
    const artifacts: PetArtifact[] = [];
    const turnOutDir = petTurnOutputDir(this.dataDir, petId, turnId);

    for (const artInput of cmd.artifacts ?? []) {
      let resolvedAbs: string;
      let sourceRelPath: string | null = null;
      // Resolve inside <petDir> first; if not inside <petDir>, allow turn's private outputDirectory.
      try {
        const insidePet = assertPetPathContained(pet.workspacePath, artInput.path);
        resolvedAbs = insidePet.absPath;
        sourceRelPath = insidePet.relPath;
      } catch (petErr) {
        if (existsSync(turnOutDir)) {
          try {
            const insideTurnOut = assertPetPathContained(turnOutDir, artInput.path);
            resolvedAbs = insideTurnOut.absPath;
            sourceRelPath = null;
          } catch {
            throw petErr;
          }
        } else {
          throw petErr;
        }
      }

      const st = statSync(resolvedAbs);
      if (!st.isFile()) {
        throw new CommandError("invalid_path", `Artifact path is not a file: ${artInput.path}`);
      }

      const bytes = readFileSync(resolvedAbs);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const artifactId = newId("part");
      const safeName = safeArtifactFilename(artInput.name);
      const immutableRelPath = `artifacts/${artifactId}/${safeName}`;
      const destPath = join(petArtifactsDir(this.dataDir, petId), artifactId, safeName);
      mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
      const tmpDest = `${destPath}.${randomUUID()}.tmp`;
      try {
        copyFileSync(resolvedAbs, tmpDest);
        renameSync(tmpDest, destPath);
      } catch (err) {
        try {
          unlinkSync(tmpDest);
        } catch {
          // ignore cleanup
        }
        throw err;
      }

      artifacts.push({
        artifactId,
        petId,
        turnId,
        messageId,
        name: artInput.name,
        mime: artInput.mime,
        sizeBytes: bytes.byteLength,
        sha256,
        sourceRelPath,
        immutableRelPath,
        width: null,
        height: null,
        lqip: null,
        createdAt: ts,
      });
    }

    let seq = 0;
    const deduplicatedState: { op: ReturnType<CommandStore["petPublishOp"]> } = { op: null };
    let publishedMessage: PetPublicMessage | null = null;

    this.repo.write(() => {
      const raceCheck = this.repo.petPublishOp(petId, cmd.opId);
      if (raceCheck) {
        if (raceCheck.payloadHash !== payloadHash) {
          throw new CommandError(
            "command_conflict",
            `Publish opId "${cmd.opId}" was already used with a different payload`,
          );
        }
        seq = Number(raceCheck.data.seq ?? 0);
        deduplicatedState.op = raceCheck;
        return;
      }

      const turn = this.repo.petTurn(turnId);
      seq = this.repo.nextPetMessageSeq(petId);
      const workersCount = this.repo
        .petWorkers(petId)
        .filter((w) => w.status === "running" || w.status === "queued" || w.status === "idle").length;
      const delegationsCount = this.repo
        .petDelegations(petId)
        .filter((d) => ["pending_delivery", "accepted", "running", "needs_input"].includes(d.status)).length;

      const message: PetPublicMessage = {
        messageId,
        seq,
        petId,
        hostId: this.hostId,
        turnId,
        role: "pet",
        intent: cmd.intent,
        mood: cmd.mood ?? null,
        text: cmd.text,
        sourceKind: mapTurnSourceToMessageSource(turn?.sourceKind),
        sourceLabel: turn?.triggerId ?? null,
        matterId: cmd.matterId ?? null,
        urgency: cmd.urgency,
        choices: (cmd.choices ?? []).map((c) => ({
          id: c.id ?? newId("ch"),
          label: c.label,
          chosen: false,
        })),
        refs: cmd.refs ?? [],
        artifacts,
        execSummary:
          cmd.intent === "answer" && turn
            ? {
                durationMs: Math.max(0, ts - (turn.startedAt ?? turn.queuedAt)),
                toolCount: turn.toolCount,
                workerCount: workersCount,
                delegationCount: delegationsCount,
                publicDelivery: "published",
              }
            : null,
        clientCommandId: cmd.commandId,
        createdAt: ts,
      };

      this.repo.savePetMessage(message);
      publishedMessage = message;
      for (const art of artifacts) {
        this.repo.savePetArtifact(art);
      }
      if (turn) {
        this.repo.savePetTurn({
          ...turn,
          publicDelivery: "published",
        });
      }
      this.repo.savePetPublishOp({
        petId,
        opId: cmd.opId,
        payloadHash,
        messageId,
        createdAt: ts,
        data: {
          messageId,
          seq: String(seq),
          turnId,
          intent: cmd.intent,
          artifactIds: artifacts.map((a) => a.artifactId),
        },
      });
    });

    if (deduplicatedState.op) {
      return {
        messageId: deduplicatedState.op.messageId,
        seq: String(deduplicatedState.op.data.seq ?? ""),
        opId: cmd.opId,
        deduplicated: "true",
      };
    }

    if (publishedMessage) {
      void this.callbacks.onMessagePublished?.(publishedMessage);
    }

    return {
      messageId,
      seq: String(seq),
      opId: cmd.opId,
    };
  }

  silenceTurn(
    cmd: CommandOf<"pet.turn.silence">,
    principal: PetTokenPrincipal | null | undefined,
  ): Record<string, string> {
    const verified = this.requireMainPrincipal(principal, cmd.petId, cmd.turnId);
    const petId = verified.petId;
    const turnId = verified.turnId;
    const payloadHash = hashPayload({ silence: true, reason: cmd.reason });

    const existingOp = this.repo.petPublishOp(petId, cmd.opId);
    if (existingOp) {
      if (existingOp.payloadHash !== payloadHash) {
        throw new CommandError(
          "command_conflict",
          `Silence opId "${cmd.opId}" was already used with a different payload`,
        );
      }
      return {
        turnId,
        publicDelivery: "silenced",
        opId: cmd.opId,
        deduplicated: "true",
      };
    }

    const ts = this.now();
    this.repo.write(() => {
      const turn = this.repo.petTurn(turnId);
      if (!turn || turn.petId !== petId) {
        throw new CommandError("not_found", `Pet turn not found: ${turnId}`);
      }
      this.repo.savePetTurn({
        ...turn,
        publicDelivery: "silenced",
        silenceReason: cmd.reason,
      });
      this.repo.savePetPublishOp({
        petId,
        opId: cmd.opId,
        payloadHash,
        messageId: turnId,
        createdAt: ts,
        data: {
          turnId,
          publicDelivery: "silenced",
          reason: cmd.reason,
        },
      });
    });

    return {
      turnId,
      publicDelivery: "silenced",
      opId: cmd.opId,
    };
  }

  answerChoice(cmd: CommandOf<"pet.choice.answer">): { messageId: string; choiceId: string } {
    this.registry.requirePet(cmd.petId);
    const msg = this.repo.petMessage(cmd.messageId);
    if (!msg || msg.petId !== cmd.petId) {
      throw new CommandError("not_found", `Pet message not found: ${cmd.messageId}`);
    }
    const targetChoice = msg.choices.find((c) => c.id === cmd.choiceId);
    if (!targetChoice) {
      throw new CommandError("not_found", `Choice not found: ${cmd.choiceId}`);
    }

    const updatedMsg: PetPublicMessage = {
      ...msg,
      choices: msg.choices.map((c) => ({ ...c, chosen: c.id === cmd.choiceId })),
    };

    this.repo.write(() => {
      this.repo.savePetMessage(updatedMsg);
    });

    if (this.callbacks.onChoiceAnswered) {
      void Promise.resolve(this.callbacks.onChoiceAnswered(cmd.petId, targetChoice.label, msg.matterId)).catch(
        (err) => {
          console.error("[pet-publication] choice answer dispatch failed:", err);
        },
      );
    }

    return { messageId: msg.messageId, choiceId: targetChoice.id };
  }

  getPublishReceipt(petId: string, opId: string) {
    this.registry.requirePet(petId);
    return this.repo.petPublishOp(petId, opId);
  }

  readArtifact(
    petId: string,
    artifactId: string,
    variant: "thumb" | "full" = "full",
  ): { artifact: PetArtifact; filePath: string; etag: string } {
    this.registry.requirePet(petId);
    const artifact = this.repo.petArtifact(artifactId);
    if (!artifact || artifact.petId !== petId) {
      throw new CommandError("not_found", `Artifact not found: ${artifactId}`);
    }
    const baseArtifactsDir = petArtifactsDir(this.dataDir, petId);
    if (!existsSync(baseArtifactsDir)) {
      throw new CommandError("not_found", "Artifact storage unavailable");
    }
    const realBase = realpathSync(baseArtifactsDir);
    const candidate = resolve(this.dataDir, "state", "pets", petId, artifact.immutableRelPath);
    if (!existsSync(candidate)) {
      throw new CommandError("not_found", "Artifact file missing");
    }
    const realFile = realpathSync(candidate);
    if (!isPathInside(realBase, realFile)) {
      throw new CommandError("invalid_path", "Artifact path escapes storage boundary");
    }
    return {
      artifact,
      filePath: realFile,
      etag: `"${artifact.sha256}-${variant}"`,
    };
  }

  // ── Matters CRUD + MATTER.md ──

  listMatters(petId: string): PetMatter[] {
    this.registry.requirePet(petId);
    return this.repo.petMatters(petId);
  }

  createMatter(cmd: CommandOf<"pet.matter.create">): PetMatter {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    const baseSlug = sanitizePetSlug(cmd.slug ?? cmd.title, "matter");
    let slug = baseSlug;
    if (this.repo.petMatterBySlug(pet.petId, slug)) {
      if (cmd.slug) {
        throw new CommandError("conflict", `Matter slug "${slug}" already exists`);
      }
      for (let i = 2; i < 1000; i++) {
        const candidate = `${baseSlug.slice(0, Math.max(1, 80 - String(i).length - 1))}-${i}`;
        if (!this.repo.petMatterBySlug(pet.petId, candidate)) {
          slug = candidate;
          break;
        }
      }
    }

    const ts = this.now();
    const fileRelPath = `matters/${slug}/MATTER.md`;
    const matter: PetMatter = {
      matterId: newId("pm"),
      petId: pet.petId,
      slug,
      title: cmd.title.trim(),
      status: "active",
      coordinationId: cmd.coordinationId ?? null,
      linkedWorkerIds: [],
      linkedAgentRefs: [],
      linkedDelegationIds: [],
      fileRelPath,
      createdAt: ts,
      updatedAt: ts,
    };

    const mdTarget = assertPetPathContained(pet.workspacePath, fileRelPath, { allowMissing: true });
    const notesTarget = assertPetPathContained(pet.workspacePath, `matters/${slug}/notes`, { allowMissing: true });
    mkdirSync(notesTarget.absPath, { recursive: true });
    atomicWriteText(mdTarget.absPath, renderMatterMd(matter, cmd.notes ?? ""));

    this.repo.write(() => this.repo.savePetMatter(matter));
    return matter;
  }

  updateMatter(cmd: CommandOf<"pet.matter.update">): PetMatter {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    const existing = this.repo.petMatter(cmd.matterId);
    if (!existing || existing.petId !== pet.petId) {
      throw new CommandError("not_found", `Matter not found: ${cmd.matterId}`);
    }
    const next: PetMatter = {
      ...existing,
      ...(cmd.title !== undefined ? { title: cmd.title.trim() } : {}),
      ...(cmd.status !== undefined ? { status: cmd.status } : {}),
      ...(cmd.linkedWorkerIds !== undefined ? { linkedWorkerIds: [...cmd.linkedWorkerIds] } : {}),
      ...(cmd.linkedAgentRefs !== undefined ? { linkedAgentRefs: [...cmd.linkedAgentRefs] } : {}),
      ...(cmd.linkedDelegationIds !== undefined ? { linkedDelegationIds: [...cmd.linkedDelegationIds] } : {}),
      updatedAt: this.now(),
    };

    const mdTarget = assertPetPathContained(pet.workspacePath, next.fileRelPath, { allowMissing: true });
    let body = cmd.notes;
    if (body === undefined && existsSync(mdTarget.absPath)) {
      body = parseMatterMd(readFileSync(mdTarget.absPath, "utf8")).body;
    }
    atomicWriteText(mdTarget.absPath, renderMatterMd(next, body ?? ""));

    this.repo.write(() => this.repo.savePetMatter(next));
    return next;
  }

  resolveMatter(cmd: CommandOf<"pet.matter.resolve">): PetMatter {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    const existing = this.repo.petMatter(cmd.matterId);
    if (!existing || existing.petId !== pet.petId) {
      throw new CommandError("not_found", `Matter not found: ${cmd.matterId}`);
    }
    const next: PetMatter = {
      ...existing,
      status: "resolved",
      updatedAt: this.now(),
    };
    const mdTarget = assertPetPathContained(pet.workspacePath, next.fileRelPath, { allowMissing: true });
    let body = existsSync(mdTarget.absPath) ? parseMatterMd(readFileSync(mdTarget.absPath, "utf8")).body : "";
    if (cmd.summary?.trim()) {
      body = body ? `${body}\n\n## Resolution\n\n${cmd.summary.trim()}` : `## Resolution\n\n${cmd.summary.trim()}`;
    }
    atomicWriteText(mdTarget.absPath, renderMatterMd(next, body));
    this.repo.write(() => this.repo.savePetMatter(next));
    return next;
  }

  archiveMatter(cmd: CommandOf<"pet.matter.archive">): PetMatter {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    const existing = this.repo.petMatter(cmd.matterId);
    if (!existing || existing.petId !== pet.petId) {
      throw new CommandError("not_found", `Matter not found: ${cmd.matterId}`);
    }
    const next: PetMatter = {
      ...existing,
      status: "archived",
      updatedAt: this.now(),
    };
    const mdTarget = assertPetPathContained(pet.workspacePath, next.fileRelPath, { allowMissing: true });
    const body = existsSync(mdTarget.absPath) ? parseMatterMd(readFileSync(mdTarget.absPath, "utf8")).body : "";
    atomicWriteText(mdTarget.absPath, renderMatterMd(next, body));
    this.repo.write(() => this.repo.savePetMatter(next));
    return next;
  }

  // ── Stage 1 Worker Report Hook ──

  reportWorker(cmd: CommandOf<"pet.worker.report">, principal: PetTokenPrincipal | null | undefined): PetWorkerSession {
    if (!principal || principal.role !== "worker") {
      throw new CommandError("forbidden", "Worker report requires an authenticated Pet Worker token");
    }
    if (principal.petId !== cmd.petId || principal.workerId !== cmd.workerId) {
      throw new CommandError("forbidden", "Worker token does not match target Pet or Worker ID");
    }
    const pet = this.registry.requirePet(cmd.petId);
    const worker = this.repo.petWorker(cmd.workerId);
    if (!worker || worker.petId !== cmd.petId) {
      throw new CommandError("not_found", `Pet worker not found: ${cmd.workerId}`);
    }

    const verifiedArtifacts: string[] = [];
    for (const rel of cmd.artifacts ?? []) {
      const checked = assertPetPathContained(pet.workspacePath, rel);
      verifiedArtifacts.push(checked.relPath);
    }

    const ts = this.now();
    const nextStatus: PetWorkerSession["status"] = cmd.status === "failed" ? "failed" : "idle";
    const updated: PetWorkerSession = {
      ...worker,
      status: nextStatus,
      latestProgress: cmd.summary,
      reportSummary: cmd.summary,
      reportArtifacts: verifiedArtifacts,
      updatedAt: ts,
      endedAt: cmd.status === "failed" ? ts : worker.endedAt,
    };

    this.repo.write(() => {
      this.repo.savePetWorker(updated);
    });
    this.callbacks.onWorkerReported?.(updated);
    return updated;
  }
}
