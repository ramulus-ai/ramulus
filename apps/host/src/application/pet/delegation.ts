// Cross-Pet & Cross-Host Delegation lifecycle, sha256 attachment/artifact verification,
// isolated state/pets/<petId>/delegations/<delegationId>/ storage, peer_direct & client_relay
// transport, cancelRequested tombstones, and coalesced P2 private_wake notifications.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import type {
  CommandOf,
  HostPetDefaults,
  PeerHostSummary,
  PetDelegation,
  PetDelegationArtifact,
  PetDelegationAttachment,
  PetSummary,
  PetTokenPrincipal,
  PetTurn,
} from "@ramulus/core";
import type { PeerHostManager } from "../../connections/peers.ts";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { PetDispatcher } from "./dispatcher.ts";
import type { PetRegistryService } from "./registry.ts";
import { petDelegationDir } from "./workspace-sync.ts";

export interface PetDelegationTarget {
  hostId: string;
  hostName: string;
  dataEpoch: string;
  petId: string;
  slug: string;
  name: string;
  isPrimary: boolean;
  status: PetSummary["status"];
  local: boolean;
  transportMode: "local" | "peer_direct" | "client_relay";
  transportModes: Array<"local" | "peer_direct" | "client_relay">;
  eligible: boolean;
  ineligibleReason: string | null;
}

export interface RelayAttachmentInput {
  name: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  contentBase64: string;
}

export interface PetDelegationServiceDeps {
  repo: CommandStore;
  hostId: string;
  hostName: string;
  dataEpoch: string;
  dataDir: string;
  petsDir: string;
  registry: PetRegistryService;
  dispatcher: PetDispatcher;
  getDefaults: () => HostPetDefaults;
  peers?: PeerHostManager | null;
  now?: () => number;
  wakeCoalesceMs?: number;
  retryBaseMs?: number;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sanitizeLeafName(name: string): string {
  const leaf = basename(name.trim()).replaceAll(/[\0/\\]/g, "_");
  if (!leaf || leaf === "." || leaf === "..") {
    throw new CommandError("invalid_path", `Invalid delegation file name: ${name}`);
  }
  return leaf;
}

function assertContainedRealPath(rootDir: string, candidatePath: string): string {
  const absRoot = resolve(rootDir);
  if (!existsSync(absRoot)) {
    throw new CommandError("not_found", "Containment root does not exist");
  }
  const realRoot = realpathSync(absRoot);
  const absCandidate = resolve(candidatePath);
  if (!existsSync(absCandidate)) {
    throw new CommandError("not_found", `Path not found: ${candidatePath}`);
  }
  const st = lstatSync(absCandidate);
  if (st.isSymbolicLink()) {
    const resolvedTarget = realpathSync(absCandidate);
    if (resolvedTarget !== realRoot && !resolvedTarget.startsWith(`${realRoot}${sep}`)) {
      throw new CommandError("forbidden", "Symlink escapes Pet containment boundary");
    }
    return resolvedTarget;
  }
  const realCandidate = realpathSync(absCandidate);
  if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${sep}`)) {
    throw new CommandError("forbidden", "Path escapes Pet containment boundary");
  }
  return realCandidate;
}

export class PetDelegationService {
  readonly #deps: PetDelegationServiceDeps;
  readonly #now: () => number;
  readonly #wakeCoalesceMs: number;
  readonly #retryBaseMs: number;
  readonly #wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #retryAttempts = new Map<string, number>();
  readonly #earlyCancelTombstones = new Set<string>();
  readonly #peerCatalogCache = new Map<string, { defaults: HostPetDefaults; pets: PetSummary[]; updatedAt: number }>();
  #closed = false;

  constructor(deps: PetDelegationServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#wakeCoalesceMs = Math.max(10, deps.wakeCoalesceMs ?? 50);
    this.#retryBaseMs = Math.max(25, deps.retryBaseMs ?? 250);
  }

  private getPeers(): PeerHostManager | null {
    return this.#deps.peers ?? null;
  }

  listDelegations(petId: string): PetDelegation[] {
    const pet = this.#deps.registry.getPet(petId);
    if (!pet) throw new CommandError("not_found", `Pet not found: ${petId}`);
    return this.#deps.repo.petDelegations(petId);
  }

  async listTargets(): Promise<PetDelegationTarget[]> {
    const defaults = this.#deps.getDefaults();
    const localPets = this.#deps.repo.petSummaries().filter((p) => p.status !== "archived");
    const targets: PetDelegationTarget[] = localPets.map((pet) => ({
      hostId: this.#deps.hostId,
      hostName: this.#deps.hostName,
      dataEpoch: this.#deps.dataEpoch,
      petId: pet.petId,
      slug: pet.slug,
      name: pet.name,
      isPrimary: pet.isPrimary,
      status: pet.status,
      local: true,
      transportMode: "local",
      transportModes: ["local"],
      eligible: true,
      ineligibleReason: null,
    }));

    const peers = this.getPeers();
    const peerSummaries = this.#deps.repo.peerHosts();
    for (const peer of peerSummaries) {
      if (!peer.enabled) continue;
      const hasPetCap = peers ? peers.hasPetCapability(peer.hostId) : peer.capabilities.includes("operate");
      let remoteCatalog: { defaults: HostPetDefaults; pets: PetSummary[] } | null = null;
      if (peers && hasPetCap && peer.connection !== "disabled") {
        try {
          remoteCatalog = await peers.listPeerPets(peer.hostId);
          if (this.#peerCatalogCache.has(peer.hostId)) this.#peerCatalogCache.delete(peer.hostId);
          else if (this.#peerCatalogCache.size >= 64) {
            const oldest = this.#peerCatalogCache.keys().next().value;
            if (oldest !== undefined) this.#peerCatalogCache.delete(oldest);
          }
          this.#peerCatalogCache.set(peer.hostId, { ...remoteCatalog, updatedAt: this.#now() });
        } catch {
          const cached = this.#peerCatalogCache.get(peer.hostId);
          if (cached) remoteCatalog = { defaults: cached.defaults, pets: cached.pets };
        }
      } else {
        const cached = this.#peerCatalogCache.get(peer.hostId);
        if (cached) remoteCatalog = { defaults: cached.defaults, pets: cached.pets };
      }

      if (!remoteCatalog) continue;
      const peerDirectOnline = peer.connection === "live";
      const transportModes: Array<"local" | "peer_direct" | "client_relay"> = peerDirectOnline
        ? ["peer_direct", "client_relay"]
        : ["client_relay"];
      const primaryMode: "peer_direct" | "client_relay" = peerDirectOnline ? "peer_direct" : "client_relay";

      for (const remotePet of remoteCatalog.pets) {
        if (remotePet.status === "archived") continue;
        let eligible = true;
        let ineligibleReason: string | null = null;
        if (!defaults.allowCrossHostDelegation) {
          eligible = false;
          ineligibleReason = "Local Host allowCrossHostDelegation is disabled";
        } else if (!remoteCatalog.defaults.allowCrossHostDelegation) {
          eligible = false;
          ineligibleReason = `Peer Host ${peer.name} has allowCrossHostDelegation disabled`;
        } else if (!hasPetCap) {
          eligible = false;
          ineligibleReason = `Peer Host ${peer.name} grant is missing 'pet' capability`;
        }
        targets.push({
          hostId: peer.hostId,
          hostName: peer.name,
          dataEpoch: peer.dataEpoch,
          petId: remotePet.petId,
          slug: remotePet.slug,
          name: remotePet.name,
          isPrimary: remotePet.isPrimary,
          status: remotePet.status,
          local: false,
          transportMode: primaryMode,
          transportModes,
          eligible,
          ineligibleReason,
        });
      }
    }

    return targets;
  }

  refreshRemoteCatalog(peerHostId: string): void {
    const peers = this.getPeers();
    if (!peers || !peers.hasPetCapability(peerHostId)) return;
    void peers
      .listPeerPets(peerHostId)
      .then((catalog) => {
        this.#peerCatalogCache.set(peerHostId, { ...catalog, updatedAt: this.#now() });
      })
      .catch(() => {});
  }

  private resolveFromAttachmentBytes(
    fromPetWorkspacePath: string,
    att: NonNullable<CommandOf<"pet.delegate.start">["attachments"]>[number],
  ): { meta: PetDelegationAttachment; bytes: Buffer } {
    const safeName = sanitizeLeafName(att.name);
    if (!att.path) {
      throw new CommandError("invalid_input", `Attachment '${safeName}' requires a Pet-relative path`);
    }
    const candidate = resolve(fromPetWorkspacePath, att.path);
    const realPath = assertContainedRealPath(fromPetWorkspacePath, candidate);
    const bytes = readFileSync(realPath);
    const actualSha = sha256Hex(bytes);
    if (att.sha256 && att.sha256 !== actualSha) {
      throw new CommandError("integrity_error", `Attachment '${safeName}' sha256 mismatch`);
    }
    if (att.sizeBytes !== undefined && att.sizeBytes !== bytes.byteLength) {
      throw new CommandError("integrity_error", `Attachment '${safeName}' sizeBytes mismatch`);
    }
    return {
      meta: {
        name: safeName,
        mime: att.mime,
        sizeBytes: bytes.byteLength,
        sha256: actualSha,
      },
      bytes,
    };
  }

  private writeAttachmentToDelegation(
    ownerPetId: string,
    delegationId: string,
    meta: PetDelegationAttachment,
    bytes: Uint8Array,
  ): void {
    const actualSha = sha256Hex(bytes);
    if (actualSha !== meta.sha256 || bytes.byteLength !== meta.sizeBytes) {
      throw new CommandError("integrity_error", `Attachment '${meta.name}' failed sha256 verification`);
    }
    const delivDir = petDelegationDir(this.#deps.dataDir, ownerPetId, delegationId);
    const attDir = join(delivDir, "attachments");
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, sanitizeLeafName(meta.name)), bytes);
  }

  private writeArtifactToDelegation(
    ownerPetId: string,
    delegationId: string,
    name: string,
    mime: string,
    bytes: Uint8Array,
    expectedSha256?: string,
    expectedSizeBytes?: number,
  ): PetDelegationArtifact {
    const safeName = sanitizeLeafName(name);
    const actualSha = sha256Hex(bytes);
    if (expectedSha256 && actualSha !== expectedSha256) {
      throw new CommandError("integrity_error", `Artifact '${safeName}' sha256 mismatch`);
    }
    if (expectedSizeBytes !== undefined && bytes.byteLength !== expectedSizeBytes) {
      throw new CommandError("integrity_error", `Artifact '${safeName}' sizeBytes mismatch`);
    }
    const delivDir = petDelegationDir(this.#deps.dataDir, ownerPetId, delegationId);
    const artDir = join(delivDir, "artifacts");
    mkdirSync(artDir, { recursive: true });
    const absDest = join(artDir, safeName);
    writeFileSync(absDest, bytes);
    const relPath = relative(this.#deps.dataDir, absDest).replaceAll("\\", "/");
    return {
      name: safeName,
      mime,
      sizeBytes: bytes.byteLength,
      sha256: actualSha,
      immutableRelPath: relPath,
    };
  }

  private loadRelayAttachmentPayloads(fromPetId: string, delegation: PetDelegation): RelayAttachmentInput[] {
    if (delegation.attachments.length === 0) return [];
    const attDir = join(petDelegationDir(this.#deps.dataDir, fromPetId, delegation.delegationId), "attachments");
    const out: RelayAttachmentInput[] = [];
    for (const att of delegation.attachments) {
      const safeName = sanitizeLeafName(att.name);
      const abs = join(attDir, safeName);
      if (!existsSync(abs)) {
        throw new CommandError(
          "not_found",
          `Missing staged attachment '${safeName}' for delegation ${delegation.delegationId}`,
        );
      }
      const bytes = readFileSync(abs);
      if (sha256Hex(bytes) !== att.sha256) {
        throw new CommandError("integrity_error", `Staged attachment '${safeName}' failed sha256 integrity check`);
      }
      out.push({
        name: safeName,
        mime: att.mime,
        sizeBytes: bytes.byteLength,
        sha256: att.sha256,
        contentBase64: bytes.toString("base64"),
      });
    }
    return out;
  }

  async start(cmd: CommandOf<"pet.delegate.start">, principal?: PetTokenPrincipal): Promise<PetDelegation> {
    if (principal) {
      if (principal.petId !== cmd.fromPetId) {
        throw new CommandError("forbidden", "Pet token does not match fromPetId");
      }
      // Zero transitive trust: a delegated session may not spawn further delegations.
      if (principal.role === "delegate") {
        throw new CommandError("forbidden", "Delegate sessions cannot initiate transitive delegations");
      }
    }

    const fromPet = this.#deps.registry.getPet(cmd.fromPetId);
    if (!fromPet || fromPet.status === "archived") {
      throw new CommandError("not_found", `Source Pet not available: ${cmd.fromPetId}`);
    }

    if (cmd.opId) {
      const existingByOp = this.#deps.repo.petDelegationByOpId(this.#deps.hostId, cmd.fromPetId, cmd.opId);
      if (existingByOp) return existingByOp;
    }

    const isLocal = cmd.toPet.hostId === this.#deps.hostId;
    const defaults = this.#deps.getDefaults();
    let transportMode: "local" | "peer_direct" | "client_relay";
    if (isLocal) {
      const targetPet = this.#deps.registry.getPet(cmd.toPet.petId);
      if (!targetPet || targetPet.status === "archived") {
        throw new CommandError("not_found", `Target Pet not available: ${cmd.toPet.petId}`);
      }
      transportMode = "local";
    } else {
      if (!defaults.allowCrossHostDelegation) {
        throw new CommandError("forbidden", "Cross-Host delegation is disabled on this Host");
      }
      const peers = this.getPeers();
      const peerRecord: PeerHostSummary | undefined = this.#deps.repo
        .peerHosts()
        .find((p) => p.hostId === cmd.toPet.hostId);
      const hasPetCap = peers
        ? peers.hasPetCapability(cmd.toPet.hostId)
        : Boolean(peerRecord?.capabilities.includes("operate"));
      if (peerRecord && peerRecord.enabled && hasPetCap && peers) {
        transportMode = "peer_direct";
      } else {
        transportMode = "client_relay";
      }
    }

    const delegationId = newId("del");
    const ts = this.#now();

    const stagedAttachments: Array<{ meta: PetDelegationAttachment; bytes: Buffer }> = [];
    for (const att of cmd.attachments ?? []) {
      stagedAttachments.push(this.resolveFromAttachmentBytes(fromPet.workspacePath, att));
    }

    for (const { meta, bytes } of stagedAttachments) {
      this.writeAttachmentToDelegation(cmd.fromPetId, delegationId, meta, bytes);
    }

    const delegation: PetDelegation = {
      delegationId,
      coordinationId: cmd.coordinationId ?? null,
      fromPet: {
        hostId: this.#deps.hostId,
        dataEpoch: this.#deps.dataEpoch,
        petId: cmd.fromPetId,
      },
      toPet: {
        hostId: cmd.toPet.hostId,
        dataEpoch: cmd.toPet.dataEpoch,
        petId: cmd.toPet.petId,
      },
      transportMode,
      title: cmd.title,
      brief: cmd.brief,
      matterId: cmd.matterId ?? null,
      attachments: stagedAttachments.map((a) => a.meta),
      status: isLocal ? "running" : "pending_delivery",
      version: isLocal ? 2 : 1,
      cancelRequested: false,
      resultSummary: null,
      needsInputPrompt: null,
      resultArtifacts: [],
      wakeDispatchedVersion: 0,
      createdAt: ts,
      updatedAt: ts,
      endedAt: null,
    };

    if (isLocal) {
      for (const { meta, bytes } of stagedAttachments) {
        this.writeAttachmentToDelegation(cmd.toPet.petId, delegationId, meta, bytes);
      }
    }

    this.#deps.repo.write(() => {
      this.#deps.repo.savePetDelegation(delegation, { direction: "outbound", opId: cmd.opId ?? null });
      if (cmd.matterId) {
        const matter = this.#deps.repo.petMatter(cmd.matterId);
        if (matter && matter.petId === cmd.fromPetId && !matter.linkedDelegationIds.includes(delegationId)) {
          this.#deps.repo.savePetMatter({
            ...matter,
            linkedDelegationIds: [...matter.linkedDelegationIds, delegationId],
            updatedAt: ts,
          });
        }
      }
    });

    if (isLocal) {
      const targetDir = petDelegationDir(this.#deps.dataDir, cmd.toPet.petId, delegationId);
      mkdirSync(targetDir, { recursive: true });
      this.#deps.dispatcher.enqueueDelegateTurn({
        petId: cmd.toPet.petId,
        delegationId,
        promptText: `Delegation "${delegation.title}" from ${fromPet.slug} (${fromPet.petId}):\n\n${delegation.brief}`,
        delegationDir: targetDir,
        attachments: stagedAttachments.map(({ meta }) => ({
          ...meta,
          path: join(targetDir, "attachments", sanitizeLeafName(meta.name)),
        })),
      });
      return delegation;
    }

    if (transportMode === "peer_direct") {
      await this.tryDeliverPeerDirect(delegation);
    }

    return this.#deps.repo.petDelegation(delegationId) ?? delegation;
  }

  private async tryDeliverPeerDirect(delegation: PetDelegation): Promise<void> {
    if (this.#closed) return;
    const latest = this.#deps.repo.petDelegation(delegation.delegationId);
    if (!latest || latest.status !== "pending_delivery") return;
    if (latest.cancelRequested) {
      this.markCancelledLocal(latest);
      return;
    }
    const peers = this.getPeers();
    if (!peers || !peers.hasPetCapability(latest.toPet.hostId)) {
      this.schedulePeerRetry(latest.delegationId);
      return;
    }

    try {
      const attachments = this.loadRelayAttachmentPayloads(latest.fromPet.petId, latest);
      const remote = await peers.relayPetDelegation(latest.toPet.hostId, {
        delegation: latest,
        attachments,
      });
      this.#retryAttempts.delete(latest.delegationId);
      const existingTimer = this.#retryTimers.get(latest.delegationId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.#retryTimers.delete(latest.delegationId);
      }
      const after = this.#deps.repo.petDelegation(latest.delegationId);
      if (after?.cancelRequested && remote.status !== "cancelled") {
        await peers.cancelPeerDelegation(latest.toPet.hostId, latest.delegationId).catch(() => {});
        this.markCancelledLocal(after);
        return;
      }
      const merged: PetDelegation = {
        ...latest,
        status: remote.status,
        version: Math.max(latest.version, remote.version),
        updatedAt: this.#now(),
      };
      this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(merged));
    } catch (err) {
      if (err instanceof CommandError && (err.code === "forbidden" || err.code === "not_found")) {
        const failed: PetDelegation = {
          ...latest,
          status: "failed",
          version: latest.version + 1,
          resultSummary: err.message,
          updatedAt: this.#now(),
          endedAt: this.#now(),
        };
        this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(failed));
        this.scheduleBatchedPrivateWake(failed.fromPet.petId);
        return;
      }
      this.schedulePeerRetry(latest.delegationId);
    }
  }

  private schedulePeerRetry(delegationId: string): void {
    if (this.#closed || this.#retryTimers.has(delegationId)) return;
    const attempt = (this.#retryAttempts.get(delegationId) ?? 0) + 1;
    this.#retryAttempts.set(delegationId, attempt);
    const delayMs = Math.min(30_000, this.#retryBaseMs * 2 ** Math.min(attempt - 1, 6));
    const timer = setTimeout(() => {
      this.#retryTimers.delete(delegationId);
      try {
        const current = this.#deps.repo.petDelegation(delegationId);
        if (!current || current.status !== "pending_delivery") return;
        void this.tryDeliverPeerDirect(current).catch((err) => {
          console.error(`[pet:delegation] peer retry failed (${delegationId}):`, err);
        });
      } catch (err) {
        console.error(`[pet:delegation] peer retry lookup failed (${delegationId}):`, err);
      }
    }, delayMs);
    timer.unref?.();
    this.#retryTimers.set(delegationId, timer);
  }

  /** Re-attempts any pending peer_direct delegations (e.g., on Peer reconnect or Host startup). */
  resyncPendingDeliveries(peerHostId?: string): void {
    const seen = new Set<string>();
    for (const d of this.#deps.repo.petDelegations()) {
      if (seen.has(d.delegationId)) continue;
      seen.add(d.delegationId);
      if (d.status !== "pending_delivery" || d.transportMode !== "peer_direct") continue;
      if (peerHostId && d.toPet.hostId !== peerHostId) continue;
      void this.tryDeliverPeerDirect(d).catch((err) => {
        console.error(`[pet:delegation] resync delivery failed (${d.delegationId}):`, err);
      });
    }
  }

  private markCancelledLocal(existing: PetDelegation): PetDelegation {
    const ts = this.#now();
    const updated: PetDelegation = {
      ...existing,
      cancelRequested: true,
      status: "cancelled",
      version: existing.version + 1,
      updatedAt: ts,
      endedAt: ts,
    };
    this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(updated));
    return updated;
  }

  async cancel(cmd: CommandOf<"pet.delegate.cancel">): Promise<PetDelegation> {
    const existing = this.#deps.repo.petDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (existing.fromPet.petId !== cmd.petId && existing.toPet.petId !== cmd.petId) {
      throw new CommandError("forbidden", "Delegation does not belong to specified Pet");
    }
    if (existing.status === "completed" || existing.status === "failed" || existing.status === "cancelled") {
      return existing;
    }

    const ts = this.#now();
    if (existing.toPet.hostId === this.#deps.hostId) {
      await this.#deps.dispatcher.cancelDelegateTurns(existing.delegationId);
      const updated = this.markCancelledLocal(existing);
      if (existing.fromPet.hostId === this.#deps.hostId) {
        this.scheduleBatchedPrivateWake(existing.fromPet.petId);
      }
      return updated;
    }

    // Origin Host cancelling remote delegation: record cancelRequested tombstone first.
    const tombstoned: PetDelegation = {
      ...existing,
      cancelRequested: true,
      status: "cancelled",
      version: existing.version + 1,
      updatedAt: ts,
      endedAt: ts,
    };
    this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(tombstoned));

    if (existing.transportMode === "peer_direct") {
      const peers = this.getPeers();
      await peers?.cancelPeerDelegation(existing.toPet.hostId, existing.delegationId).catch(() => {});
    }
    return tombstoned;
  }

  async reply(cmd: CommandOf<"pet.delegate.reply">): Promise<PetDelegation> {
    const existing = this.#deps.repo.petDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (existing.fromPet.petId !== cmd.petId && existing.toPet.petId !== cmd.petId) {
      throw new CommandError("forbidden", "Delegation does not belong to specified Pet");
    }
    if (existing.status !== "needs_input") {
      throw new CommandError("invalid_state", `Delegation is in status '${existing.status}', expected 'needs_input'`);
    }

    const ts = this.#now();
    if (existing.toPet.hostId === this.#deps.hostId) {
      const updated: PetDelegation = {
        ...existing,
        status: "running",
        version: existing.version + 1,
        needsInputPrompt: cmd.text,
        updatedAt: ts,
        endedAt: null,
      };
      this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(updated));
      const targetDir = petDelegationDir(this.#deps.dataDir, updated.toPet.petId, updated.delegationId);
      mkdirSync(targetDir, { recursive: true });
      this.#deps.dispatcher.enqueueDelegateTurn({
        petId: updated.toPet.petId,
        delegationId: updated.delegationId,
        promptText: `User/Caller reply to your question:\n${cmd.text}`,
        delegationDir: targetDir,
      });
      return updated;
    }

    if (existing.transportMode === "peer_direct") {
      const peers = this.getPeers();
      if (peers) {
        await peers.replyPeerDelegation(existing.toPet.hostId, existing.delegationId, cmd.text);
      }
    }
    const updated: PetDelegation = {
      ...existing,
      status: "running",
      version: existing.version + 1,
      needsInputPrompt: cmd.text,
      updatedAt: ts,
      endedAt: null,
    };
    this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(updated));
    return updated;
  }

  async report(cmd: CommandOf<"pet.delegate.report">, principal?: PetTokenPrincipal): Promise<PetDelegation> {
    if (
      !principal ||
      principal.role !== "delegate" ||
      principal.petId !== cmd.petId ||
      principal.delegationId !== cmd.delegationId
    ) {
      throw new CommandError("forbidden", "pet.delegate.report requires a matching delegate PetToken");
    }

    const existing = this.#deps.repo.petDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (existing.toPet.petId !== cmd.petId || existing.toPet.hostId !== this.#deps.hostId) {
      throw new CommandError("forbidden", "Delegation target does not match this Pet/Host");
    }
    if (existing.cancelRequested || existing.status === "cancelled") {
      return existing.status === "cancelled" ? existing : this.markCancelledLocal(existing);
    }

    const targetPet = this.#deps.registry.requirePet(cmd.petId);
    const delivDir = petDelegationDir(this.#deps.dataDir, cmd.petId, cmd.delegationId);
    const petRootDir = targetPet.workspacePath;
    const savedArtifacts: PetDelegationArtifact[] = [];

    for (const art of cmd.artifacts ?? []) {
      const safeName = sanitizeLeafName(art.name);
      let srcRealPath: string;
      if (art.path) {
        const candidateFromDeliv = resolve(delivDir, art.path);
        const candidateFromPet = resolve(petRootDir, art.path);
        if (existsSync(candidateFromDeliv)) {
          srcRealPath = assertContainedRealPath(delivDir, candidateFromDeliv);
        } else {
          srcRealPath = assertContainedRealPath(petRootDir, candidateFromPet);
        }
      } else {
        srcRealPath = assertContainedRealPath(delivDir, join(delivDir, safeName));
      }
      const bytes = readFileSync(srcRealPath);
      const saved = this.writeArtifactToDelegation(
        cmd.petId,
        cmd.delegationId,
        safeName,
        art.mime,
        bytes,
        art.sha256,
        art.sizeBytes,
      );
      savedArtifacts.push(saved);
    }

    const ts = this.#now();
    const updated: PetDelegation = {
      ...existing,
      status: cmd.status,
      version: existing.version + 1,
      resultSummary: cmd.summary,
      needsInputPrompt: cmd.status === "needs_input" ? (cmd.needsInputPrompt ?? cmd.summary) : null,
      resultArtifacts: savedArtifacts.length > 0 ? savedArtifacts : existing.resultArtifacts,
      updatedAt: ts,
      endedAt: cmd.status === "needs_input" ? null : ts,
    };

    this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(updated));

    if (updated.fromPet.hostId === this.#deps.hostId) {
      this.scheduleBatchedPrivateWake(updated.fromPet.petId);
    }
    return updated;
  }

  /** Host B accepts a cross-Host delegation (via peer_direct HTTP or client_relay command). */
  async relayAccept(cmd: CommandOf<"pet.delegate.relayAccept">): Promise<PetDelegation> {
    const defaults = this.#deps.getDefaults();
    if (!defaults.allowCrossHostDelegation) {
      throw new CommandError("forbidden", "Cross-Host delegation is disabled on this target Host");
    }

    const incoming = cmd.delegation;
    if (incoming.toPet.hostId !== this.#deps.hostId) {
      throw new CommandError("invalid_input", `Target hostId '${incoming.toPet.hostId}' does not match this Host`);
    }
    const targetPet = this.#deps.registry.getPet(incoming.toPet.petId);
    if (!targetPet || targetPet.status === "archived") {
      throw new CommandError("not_found", `Target Pet not found or archived: ${incoming.toPet.petId}`);
    }

    const existing = this.#deps.repo.petDelegation(incoming.delegationId);
    const earlyCancelled = this.#earlyCancelTombstones.delete(incoming.delegationId);
    if (existing?.cancelRequested || existing?.status === "cancelled" || incoming.cancelRequested || earlyCancelled) {
      const ts = this.#now();
      const cancelled: PetDelegation = {
        ...(existing ?? incoming),
        cancelRequested: true,
        status: "cancelled",
        version: Math.max(existing?.version ?? 1, incoming.version) + 1,
        updatedAt: ts,
        endedAt: ts,
      };
      this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(cancelled, { direction: "inbound" }));
      return cancelled;
    }
    if (
      existing &&
      (existing.status === "running" ||
        existing.status === "needs_input" ||
        existing.status === "completed" ||
        existing.status === "failed")
    ) {
      return existing;
    }

    const delivDir = petDelegationDir(this.#deps.dataDir, targetPet.petId, incoming.delegationId);
    mkdirSync(delivDir, { recursive: true });

    const providedByName = new Map((cmd.attachments ?? []).map((a) => [sanitizeLeafName(a.name), a]));
    for (const expected of incoming.attachments) {
      const safeName = sanitizeLeafName(expected.name);
      const stagedPath = join(delivDir, "attachments", safeName);
      if (existsSync(stagedPath)) {
        const bytes = readFileSync(stagedPath);
        if (sha256Hex(bytes) !== expected.sha256) {
          throw new CommandError("integrity_error", `Existing staged attachment '${safeName}' sha256 mismatch`);
        }
        continue;
      }
      const inline = providedByName.get(safeName);
      if (!inline) {
        throw new CommandError("invalid_input", `Missing relay attachment payload for '${safeName}'`);
      }
      if (inline.sha256 !== expected.sha256 || inline.sizeBytes !== expected.sizeBytes) {
        throw new CommandError("integrity_error", `Attachment metadata mismatch for '${safeName}'`);
      }
      const bytes = Buffer.from(inline.contentBase64, "base64");
      this.writeAttachmentToDelegation(targetPet.petId, incoming.delegationId, expected, bytes);
    }

    const ts = this.#now();
    const accepted: PetDelegation = {
      ...incoming,
      status: "running",
      version: Math.max(incoming.version, 2),
      updatedAt: ts,
      endedAt: null,
    };
    this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(accepted, { direction: "inbound" }));
    this.#deps.dispatcher.enqueueDelegateTurn({
      petId: targetPet.petId,
      delegationId: accepted.delegationId,
      promptText: `Cross-Host delegation "${accepted.title}" from ${accepted.fromPet.petId}@${accepted.fromPet.hostId}:\n\n${accepted.brief}`,
      delegationDir: delivDir,
      attachments: accepted.attachments.map((meta) => ({
        ...meta,
        path: join(delivDir, "attachments", sanitizeLeafName(meta.name)),
      })),
    });
    return accepted;
  }

  /** Host A receives a client-relayed result from Host B and schedules batched P2 wake. */
  async relayDeliverResult(cmd: CommandOf<"pet.delegate.relayDeliverResult">): Promise<PetDelegation> {
    const existing = this.#deps.repo.petDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (existing.fromPet.hostId !== this.#deps.hostId) {
      throw new CommandError("forbidden", "relayDeliverResult must target the originating Host");
    }

    // Honor local cancelRequested tombstone without resurrecting completed output.
    if (existing.cancelRequested || existing.status === "cancelled") {
      return existing;
    }
    if (cmd.version < existing.version) {
      return existing;
    }
    if (cmd.version === existing.version && existing.status === cmd.status) {
      return existing;
    }

    const savedArtifacts: PetDelegationArtifact[] = [];
    for (const art of cmd.resultArtifacts ?? []) {
      if (!art.contentBase64) {
        savedArtifacts.push({
          name: sanitizeLeafName(art.name),
          mime: art.mime,
          sizeBytes: art.sizeBytes,
          sha256: art.sha256,
          immutableRelPath:
            art.immutableRelPath ??
            `state/pets/${existing.fromPet.petId}/delegations/${existing.delegationId}/artifacts/${sanitizeLeafName(art.name)}`,
        });
        continue;
      }
      const bytes = Buffer.from(art.contentBase64, "base64");
      savedArtifacts.push(
        this.writeArtifactToDelegation(
          existing.fromPet.petId,
          existing.delegationId,
          art.name,
          art.mime,
          bytes,
          art.sha256,
          art.sizeBytes,
        ),
      );
    }

    const ts = this.#now();
    const updated: PetDelegation = {
      ...existing,
      status: cmd.status,
      version: Math.max(existing.version + 1, cmd.version),
      resultSummary: cmd.resultSummary ?? existing.resultSummary,
      needsInputPrompt: cmd.status === "needs_input" ? (cmd.needsInputPrompt ?? existing.needsInputPrompt) : null,
      resultArtifacts: savedArtifacts.length > 0 ? savedArtifacts : existing.resultArtifacts,
      updatedAt: ts,
      endedAt: cmd.status === "needs_input" ? null : ts,
    };

    this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(updated));

    if (
      updated.status === "completed" ||
      updated.status === "failed" ||
      updated.status === "needs_input" ||
      updated.status === "cancelled"
    ) {
      this.scheduleBatchedPrivateWake(updated.fromPet.petId);
    }
    return updated;
  }

  /** Called when Peer Host emits `pet.delegation.upserted` over Peer SSE (`peer_direct`). */
  async onPeerDelegationUpdate(peerHostId: string, remote: PetDelegation): Promise<void> {
    const existing = this.#deps.repo.petDelegation(remote.delegationId);
    if (!existing) return;
    if (existing.fromPet.hostId !== this.#deps.hostId || existing.toPet.hostId !== peerHostId) return;

    if (existing.cancelRequested && remote.status !== "cancelled") {
      const peers = this.getPeers();
      await peers?.cancelPeerDelegation(peerHostId, remote.delegationId).catch(() => {});
      return;
    }

    if (remote.version <= existing.version && remote.status === existing.status) return;

    const peers = this.getPeers();
    const localArtifacts: PetDelegationArtifact[] = [];
    if (peers && remote.resultArtifacts.length > 0) {
      for (const art of remote.resultArtifacts) {
        const downloaded = await peers
          .downloadPeerDelegationArtifact(peerHostId, remote.delegationId, art.name)
          .catch(() => null);
        if (downloaded) {
          localArtifacts.push(
            this.writeArtifactToDelegation(
              existing.fromPet.petId,
              existing.delegationId,
              art.name,
              art.mime,
              downloaded.bytes,
              art.sha256,
              art.sizeBytes,
            ),
          );
        } else {
          localArtifacts.push(art);
        }
      }
    }

    const updated: PetDelegation = {
      ...existing,
      status: remote.status,
      version: Math.max(existing.version, remote.version),
      resultSummary: remote.resultSummary,
      needsInputPrompt: remote.needsInputPrompt,
      resultArtifacts: localArtifacts.length > 0 ? localArtifacts : existing.resultArtifacts,
      updatedAt: this.#now(),
      endedAt: remote.endedAt,
    };
    this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(updated));

    if (
      updated.status === "completed" ||
      updated.status === "failed" ||
      updated.status === "needs_input" ||
      updated.status === "cancelled"
    ) {
      this.scheduleBatchedPrivateWake(updated.fromPet.petId);
    }
  }

  private scheduleBatchedPrivateWake(fromPetId: string): void {
    if (this.#closed || this.#wakeTimers.has(fromPetId)) return;
    const timer = setTimeout(() => {
      this.#wakeTimers.delete(fromPetId);
      try {
        this.flushBatchedPrivateWake(fromPetId);
      } catch (err) {
        console.error(`[pet:delegation] batched wake failed (${fromPetId}):`, err);
      }
    }, this.#wakeCoalesceMs);
    timer.unref?.();
    this.#wakeTimers.set(fromPetId, timer);
  }

  onDelegateTurnFinished(delegationId: string, status: PetTurn["status"], error: string | null): void {
    if (this.#closed) return;
    const existing = this.#deps.repo.petDelegation(delegationId);
    if (!existing) return;
    if (
      existing.status === "completed" ||
      existing.status === "failed" ||
      existing.status === "cancelled" ||
      existing.status === "needs_input"
    ) {
      return;
    }
    const ts = this.#now();
    if (existing.cancelRequested || status === "cancelled") {
      const cancelled = this.markCancelledLocal(existing);
      if (cancelled.fromPet.hostId === this.#deps.hostId) {
        this.scheduleBatchedPrivateWake(cancelled.fromPet.petId);
      }
      return;
    }
    const summary =
      status === "failed" || status === "unknown"
        ? (error ?? "Delegate turn ended with failure")
        : "Delegate turn finished without calling pet.delegate.report";
    const failed: PetDelegation = {
      ...existing,
      status: "failed",
      version: existing.version + 1,
      resultSummary: summary,
      updatedAt: ts,
      endedAt: ts,
    };
    this.#deps.repo.write(() => this.#deps.repo.savePetDelegation(failed));
    if (failed.fromPet.hostId === this.#deps.hostId) {
      this.scheduleBatchedPrivateWake(failed.fromPet.petId);
    }
  }

  flushBatchedPrivateWake(fromPetId: string): void {
    const rawPet = this.#deps.registry.getPet(fromPetId);
    if (!rawPet || rawPet.status !== "active") return;
    let pet: PetSummary | ReturnType<PetRegistryService["checkAvailability"]>;
    try {
      pet = this.#deps.registry.checkAvailability(fromPetId, { throwIfUnavailable: false });
    } catch {
      return;
    }
    if (pet.status !== "active") return;

    const delegations = this.#deps.repo
      .petDelegations(fromPetId)
      .filter(
        (d) =>
          d.fromPet.hostId === this.#deps.hostId &&
          d.fromPet.petId === fromPetId &&
          d.wakeDispatchedVersion < d.version &&
          (d.status === "completed" || d.status === "failed" || d.status === "needs_input" || d.status === "cancelled"),
      );
    if (delegations.length === 0) return;

    const lines = delegations.map((d) => {
      const petObj = this.#deps.registry.getPet(d.toPet.petId);
      const targetLabel = `${petObj?.slug ?? d.toPet.petId}@${d.toPet.hostId}`;
      const detail =
        d.status === "needs_input"
          ? `needs_input: ${d.needsInputPrompt ?? "(no prompt)"}`
          : (d.resultSummary ?? d.status);
      const artNote = d.resultArtifacts.length > 0 ? ` [${d.resultArtifacts.length} artifact(s)]` : "";
      return `- ${d.delegationId} (${targetLabel}, "${d.title}") -> ${d.status}: ${detail}${artNote}`;
    });

    const wakePrompt = [
      `Delegation update batch (${delegations.length}):`,
      ...lines,
      "Review these updates, decide whether to answer/follow up, and publish or silence as appropriate.",
    ].join("\n");

    try {
      this.#deps.dispatcher.enqueueMainTurn({
        petId: fromPetId,
        priority: "P2",
        sourceKind: "internal_wake",
        promptText: wakePrompt,
      });
    } catch {
      // Leave wakeDispatchedVersion untouched so it retries on resume/availability recovery.
      return;
    }

    const ts = this.#now();
    this.#deps.repo.write(() => {
      for (const d of delegations) {
        this.#deps.repo.savePetDelegation({
          ...d,
          wakeDispatchedVersion: d.version,
          updatedAt: ts,
        });
      }
    });
  }

  // ── HTTP / Relay Helpers ──────────────────────────────────────────────────────

  async relayCancelDelegation(
    delegationId: string,
  ): Promise<PetDelegation | { delegationId: string; cancelRequested: true; status: "cancelled" }> {
    const existing = this.#deps.repo.petDelegation(delegationId);
    if (!existing) {
      if (this.#earlyCancelTombstones.size >= 256) {
        const oldest = this.#earlyCancelTombstones.values().next().value;
        if (oldest !== undefined) this.#earlyCancelTombstones.delete(oldest);
      }
      this.#earlyCancelTombstones.add(delegationId);
      return { delegationId, cancelRequested: true, status: "cancelled" };
    }
    return await this.cancel({
      type: "pet.delegate.cancel",
      commandId: `relay-cancel-${this.#now()}`,
      petId: existing.toPet.petId,
      delegationId,
    });
  }

  getRelayDelegation(delegationId: string): PetDelegation {
    const existing = this.#deps.repo.petDelegation(delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${delegationId}`);
    return existing;
  }

  async relayUploadAttachment(delegationId: string, body: RelayAttachmentInput): Promise<{ ok: true }> {
    const existing = this.#deps.repo.petDelegation(delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${delegationId}`);
    if (existing.toPet.hostId !== this.#deps.hostId) {
      throw new CommandError("forbidden", "Delegation target is not on this Host");
    }
    const safeName = sanitizeLeafName(body.name);
    const bytes = Buffer.from(body.contentBase64, "base64");
    this.writeAttachmentToDelegation(
      existing.toPet.petId,
      delegationId,
      { name: safeName, mime: body.mime, sizeBytes: body.sizeBytes, sha256: body.sha256 },
      bytes,
    );
    return { ok: true };
  }

  getOutboundAttachment(
    petId: string,
    delegationId: string,
    name: string,
  ): { bytes: Buffer; mime: string; sha256: string } {
    const existing = this.#deps.repo.petDelegation(delegationId);
    if (!existing || existing.fromPet.petId !== petId) {
      throw new CommandError("not_found", `Delegation attachment not found: ${delegationId}/${name}`);
    }
    const safeName = sanitizeLeafName(name);
    const meta = existing.attachments.find((a) => sanitizeLeafName(a.name) === safeName);
    if (!meta) throw new CommandError("not_found", `Attachment '${safeName}' not listed on delegation`);
    const delivDir = petDelegationDir(this.#deps.dataDir, petId, delegationId);
    const realPath = assertContainedRealPath(delivDir, join(delivDir, "attachments", safeName));
    const bytes = readFileSync(realPath);
    if (sha256Hex(bytes) !== meta.sha256) {
      throw new CommandError("integrity_error", `Attachment '${safeName}' sha256 mismatch`);
    }
    return { bytes, mime: meta.mime, sha256: meta.sha256 };
  }

  getRelayArtifact(delegationId: string, name: string): { bytes: Buffer; mime: string; sha256: string } {
    const existing = this.#deps.repo.petDelegation(delegationId);
    if (!existing || existing.toPet.hostId !== this.#deps.hostId) {
      throw new CommandError("not_found", `Relay delegation artifact not found: ${delegationId}/${name}`);
    }
    const safeName = sanitizeLeafName(name);
    const art = existing.resultArtifacts.find((a) => sanitizeLeafName(a.name) === safeName);
    if (!art) throw new CommandError("not_found", `Artifact '${safeName}' not found on delegation`);
    const delivDir = petDelegationDir(this.#deps.dataDir, existing.toPet.petId, delegationId);
    const realPath = assertContainedRealPath(delivDir, join(delivDir, "artifacts", safeName));
    const bytes = readFileSync(realPath);
    if (sha256Hex(bytes) !== art.sha256) {
      throw new CommandError("integrity_error", `Artifact '${safeName}' sha256 mismatch`);
    }
    return { bytes, mime: art.mime, sha256: art.sha256 };
  }

  cleanupPetDelegations(petId: string): void {
    const wakeTimer = this.#wakeTimers.get(petId);
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      this.#wakeTimers.delete(petId);
    }
    const delegations = this.#deps.repo.petDelegations(petId);
    for (const d of delegations) {
      const retryTimer = this.#retryTimers.get(d.delegationId);
      if (retryTimer) {
        clearTimeout(retryTimer);
        this.#retryTimers.delete(d.delegationId);
      }
      if (d.toPet.petId === petId && d.toPet.hostId === this.#deps.hostId) {
        void this.#deps.dispatcher.cancelDelegateTurns(d.delegationId);
      }
    }
  }

  close(): void {
    this.#closed = true;
    for (const t of this.#wakeTimers.values()) clearTimeout(t);
    this.#wakeTimers.clear();
    for (const t of this.#retryTimers.values()) clearTimeout(t);
    this.#retryTimers.clear();
  }
}
