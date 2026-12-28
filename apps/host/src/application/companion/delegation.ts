// Cross-Companion & Cross-Host Delegation lifecycle, sha256 attachment/artifact verification,
// isolated state/companions/<companionId>/delegations/<delegationId>/ storage, peer_direct & client_relay
// transport, cancelRequested tombstones, and coalesced P2 private_wake notifications.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import type {
  CommandOf,
  CompanionDelegation,
  CompanionDelegationArtifact,
  CompanionDelegationAttachment,
  CompanionSummary,
  CompanionTokenPrincipal,
  CompanionTurn,
  HostCompanionDefaults,
  PeerHostSummary,
} from "@ramulus/core";
import { type RelayTransferRequest, type RelayTransferResponse, RelayUploadManifest } from "@ramulus/core";
import type { PeerHostManager } from "../../connections/peers.ts";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { CompanionDispatcher } from "./dispatcher.ts";
import { PeerCatalogs } from "./peer-catalog.ts";
import type { CompanionRegistryService } from "./registry.ts";
import { RelayTransferStore } from "./relay-transfer.ts";
import { companionDelegationDir } from "./workspace-sync.ts";

export interface CompanionDelegationTarget {
  hostId: string;
  hostName: string;
  dataEpoch: string;
  companionId: string;
  slug: string;
  name: string;
  isPrimary: boolean;
  status: CompanionSummary["status"];
  local: boolean;
  transportMode: "local" | "peer_direct" | "client_relay";
  transportModes: Array<"local" | "peer_direct" | "client_relay">;
  eligible: boolean;
  ineligibleReason: string | null;
  catalogUpdatedAt?: number;
  catalogStale?: boolean;
}

export interface RelayAttachmentInput {
  name: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  contentBase64: string;
}

export interface CompanionDelegationServiceDeps {
  repo: CommandStore;
  hostId: string;
  hostName: string;
  dataEpoch: string;
  dataDir: string;
  companionsDir: string;
  registry: CompanionRegistryService;
  dispatcher: CompanionDispatcher;
  getDefaults: () => HostCompanionDefaults;
  peers?: PeerHostManager | null;
  now?: () => number;
  wakeCoalesceMs?: number;
  retryBaseMs?: number;
  relayUploadsEnabled?: () => boolean;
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

function relayLeaf(name: string): boolean {
  return name === sanitizeLeafName(name) && !/[\\/:]/.test(name) && !Array.from(name).some((c) => c.charCodeAt(0) < 32);
}

function assertRelayNames(files: readonly { name: string }[]) {
  if (
    files.some((f) => !relayLeaf(f.name)) ||
    new Set(files.map((f) => f.name.normalize().toLowerCase())).size !== files.length
  )
    throw new CommandError("invalid_input", "Invalid or duplicate relay file names");
}

function sameFile(a: CompanionDelegationAttachment, b: CompanionDelegationAttachment) {
  return a.name === b.name && a.sizeBytes === b.sizeBytes && a.mime === b.mime && a.sha256 === b.sha256;
}

function verifiedInline(file: RelayAttachmentInput) {
  const bytes = Buffer.from(file.contentBase64, "base64");
  if (bytes.byteLength !== file.sizeBytes || sha256Hex(bytes) !== file.sha256)
    throw new CommandError("integrity_error", "Relay file does not match its manifest");
  return bytes;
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
      throw new CommandError("forbidden", "Symlink escapes Companion containment boundary");
    }
    return resolvedTarget;
  }
  const realCandidate = realpathSync(absCandidate);
  if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${sep}`)) {
    throw new CommandError("forbidden", "Path escapes Companion containment boundary");
  }
  return realCandidate;
}

interface RelayDispatch {
  delegationId: string;
  version: number;
  ownerHash: string;
}

function ownerHash(owner?: string) {
  return sha256Hex(Buffer.from(JSON.stringify(owner ?? null)));
}

const MAX_RETRIES = 12;
const RETRY_WINDOW_MS = 5 * 60_000;
const MAX_RESULT_LOOKUPS = 4;

interface PendingPeerResult {
  version: number;
  fingerprint: string;
  startedAt: number;
}

function peerResultKey(id: string) {
  return `companion.peer.result.${id}`;
}

function artifactDirectory(root: string, version?: number) {
  // A partial follow-up must not overwrite files from an earlier committed receipt.
  return version === undefined ? join(root, "artifacts") : join(root, "artifacts", `v${version}`);
}

function storedArtifactPath(dataDir: string, root: string, file: CompanionDelegationArtifact) {
  // Use only the local committed reference. Earlier receipts used flat paths.
  const path = resolve(dataDir, file.immutableRelPath);
  const rel = relative(artifactDirectory(root), path).split(sep);
  if (
    (rel.length !== 1 && !(rel.length === 2 && /^v[0-9]+$/.test(rel[0] ?? ""))) ||
    rel.at(-1) !== sanitizeLeafName(file.name) ||
    assertContainedRealPath(root, path) !== path
  )
    throw new CommandError("invalid_path", "Invalid local result path");
  return path;
}

async function matchesPeerArtifact(root: string, path: string, art: CompanionDelegationArtifact, signal: AbortSignal) {
  const info = lstatSync(path);
  if (!info.isFile()) throw new CommandError("invalid_path", "Invalid staged peer artifact");
  if (info.size !== art.sizeBytes) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(assertContainedRealPath(root, path), { signal })) hash.update(chunk);
  return hash.digest("hex") === art.sha256;
}

function resultFingerprint(receipt: CompanionDelegation) {
  const files = receipt.resultArtifacts.map(({ name, mime, sizeBytes, sha256 }) => [name, mime, sizeBytes, sha256]);
  return sha256Hex(
    Buffer.from(JSON.stringify([receipt.status, receipt.resultSummary, receipt.needsInputPrompt, files])),
  );
}

function permanentPeerError(error: unknown) {
  return (
    error instanceof CommandError &&
    [
      "forbidden",
      "peer_dispatch_forbidden",
      "not_found",
      "invalid_input",
      "invalid_state",
      "invalid_path",
      "integrity_error",
      "payload_too_large",
      "not_implemented",
    ].includes(error.code)
  );
}

function sameDelegation(a: CompanionDelegation, b: CompanionDelegation) {
  return (
    a.delegationId === b.delegationId &&
    a.fromCompanion.hostId === b.fromCompanion.hostId &&
    a.fromCompanion.companionId === b.fromCompanion.companionId &&
    a.fromCompanion.dataEpoch === b.fromCompanion.dataEpoch &&
    a.toCompanion.hostId === b.toCompanion.hostId &&
    a.toCompanion.companionId === b.toCompanion.companionId &&
    a.toCompanion.dataEpoch === b.toCompanion.dataEpoch
  );
}

export class CompanionDelegationService {
  readonly #deps: CompanionDelegationServiceDeps;
  readonly #now: () => number;
  readonly #wakeCoalesceMs: number;
  readonly #retryBaseMs: number;
  readonly #wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #retryAttempts = new Map<string, number>();
  readonly #resultLookups = new Map<string, CompanionDelegation>();
  #activeLookups = 0;
  // Authorization is request-scoped. A resumed upload must use the current
  // caller's grant, never a callback retained from the original negotiation.
  readonly #transferOwner = new AsyncLocalStorage<{ owner: string; check: (() => void) | undefined }>();
  readonly #catalogs: PeerCatalogs | null;
  readonly #inFlight = new Map<
    string,
    { version: number; hostId: string; controller: AbortController; task: Promise<void>; receiptVersion?: number }
  >();
  #closed = false;
  readonly #uploads: RelayTransferStore;

  constructor(deps: CompanionDelegationServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#catalogs = deps.peers ? new PeerCatalogs(deps.peers, this.#now) : null;
    this.#wakeCoalesceMs = Math.max(10, deps.wakeCoalesceMs ?? 50);
    this.#retryBaseMs = Math.max(25, deps.retryBaseMs ?? 250);
    this.#uploads = new RelayTransferStore({
      root: join(deps.dataDir, "state", "relay-uploads"),
      dataDir: deps.dataDir,
      ...(deps.relayUploadsEnabled ? { enabled: deps.relayUploadsEnabled } : {}),
      now: this.#now,
      authorize: (manifest, side) => this.checkRelayTransfer(manifest, side),
      lookupDelegation: (id) => deps.repo.companionDelegation(id, { requireReadable: true }),
      sourcePath: (m, index) => {
        const result = m.direction === "result";
        const owner = result ? m.toCompanion : m.fromCompanion;
        const root = companionDelegationDir(deps.dataDir, owner.companionId, m.delegationId);
        const file = m.files[index];
        if (!file) throw new CommandError("invalid_input", "Missing relay source");
        if (!result) return assertContainedRealPath(root, join(root, "attachments", file.name));
        const art = deps.repo.companionDelegation(m.delegationId)?.resultArtifacts[index];
        if (!art || !sameFile(art, file)) throw new CommandError("integrity_error", "Missing relay result");
        return storedArtifactPath(deps.dataDir, root, art);
      },
    });
  }

  recoverRelayUploads(): void {
    if (this.#closed) return;
    void this.#uploads.recover().catch(() => {
      /* Retried by the next transfer. */
    });
  }

  private checkRelayTransfer(m: RelayUploadManifest, side: "send" | "receive") {
    const operator = this.#transferOwner.getStore();
    operator?.check?.();
    const local = (m.direction === "accept") === (side === "send") ? m.fromCompanion : m.toCompanion;
    if (
      this.#closed ||
      !this.#deps.getDefaults().allowCrossHostDelegation ||
      local.hostId !== this.#deps.hostId ||
      local.dataEpoch !== this.#deps.dataEpoch ||
      m.fromCompanion.hostId === m.toCompanion.hostId ||
      !relayLeaf(local.companionId) ||
      !relayLeaf(m.delegationId) ||
      m.files.some((f) => !relayLeaf(f.name)) ||
      new Set(m.files.map((f) => f.name.normalize().toLowerCase())).size !== m.files.length
    )
      throw new CommandError("forbidden", "Relay transfer scope mismatch");
    if (this.#deps.registry.checkAvailability(local.companionId, { throwIfUnavailable: true }).status !== "active")
      throw new CommandError("invalid_state", "Relay owner unavailable");
    const d = this.#deps.repo.companionDelegation(m.delegationId);
    if (
      d?.cancelRequested ||
      d?.status === "cancelled" ||
      (side === "receive" &&
        m.direction === "accept" &&
        this.earlyCancelled(m.delegationId, m.toCompanion.companionId, operator?.owner))
    )
      throw new CommandError("invalid_state", "Cancelled delegation");
    if (!d && side === "receive" && m.direction === "accept") return;
    const matches = (a: CompanionDelegation["fromCompanion"], b: CompanionDelegation["fromCompanion"]) =>
      a.hostId === b.hostId && a.companionId === b.companionId && a.dataEpoch === b.dataEpoch;
    if (
      !d ||
      d.transportMode !== "client_relay" ||
      !matches(d.fromCompanion, m.fromCompanion) ||
      !matches(d.toCompanion, m.toCompanion) ||
      d.version > m.version ||
      (side === "send" && d.version !== m.version)
    )
      throw new CommandError("forbidden", "Delegation version or identity changed");
    if (side === "send") {
      const files = m.direction === "accept" ? d.attachments : d.resultArtifacts;
      if (
        m.files.length !== files.length ||
        m.files.some((f, i) => {
          const actual = files[i];
          return (
            !actual ||
            actual.name !== f.name ||
            actual.sizeBytes !== f.sizeBytes ||
            actual.mime !== f.mime ||
            actual.sha256 !== f.sha256
          );
        })
      )
        throw new CommandError("forbidden", "Delegation files changed");
    }
  }

  async relayTransfer(owner: string, req: RelayTransferRequest, check?: () => void): Promise<RelayTransferResponse> {
    if (req.op !== "cancel" && !this.#deps.getDefaults().allowCrossHostDelegation)
      throw new CommandError("forbidden", "Cross-Host delegation is disabled");
    return this.#transferOwner.run({ owner, check }, () => this.#uploads.transfer(owner, req));
  }

  private getPeers(): PeerHostManager | null {
    return this.#deps.peers ?? null;
  }

  listDelegations(companionId: string): CompanionDelegation[] {
    const companion = this.#deps.registry.getCompanion(companionId);
    if (!companion) throw new CommandError("not_found", `Companion not found: ${companionId}`);
    return this.#deps.repo.companionDelegations(companionId);
  }

  async listTargets(waitForPeers = false): Promise<CompanionDelegationTarget[]> {
    const localCompanions = this.#deps.repo.companionSummaries().filter((p) => p.status !== "archived");
    const targets: CompanionDelegationTarget[] = localCompanions.map((companion) => {
      const eligible = companion.status === "active";
      const ineligibleReason = eligible
        ? null
        : companion.status === "paused"
          ? "Companion is paused"
          : "Companion workspace is unavailable";
      return {
        hostId: this.#deps.hostId,
        hostName: this.#deps.hostName,
        dataEpoch: this.#deps.dataEpoch,
        companionId: companion.companionId,
        slug: companion.slug,
        name: companion.name,
        isPrimary: companion.isPrimary,
        status: companion.status,
        local: true,
        transportMode: "local",
        transportModes: ["local"],
        eligible,
        ineligibleReason,
      };
    });

    const peerSummaries = this.#deps.repo.peerHosts();
    if (!this.#catalogs) return targets;
    const catalogs = await this.#catalogs.list(peerSummaries, waitForPeers);
    const defaults = this.#deps.getDefaults();
    for (const peer of peerSummaries) {
      const remoteCatalog = catalogs.get(peer.hostId);
      if (!remoteCatalog) continue;
      const peerDirectOnline = peer.connection === "live";
      const transportModes: Array<"local" | "peer_direct" | "client_relay"> = peerDirectOnline
        ? ["peer_direct", "client_relay"]
        : ["client_relay"];
      const primaryMode: "peer_direct" | "client_relay" = peerDirectOnline ? "peer_direct" : "client_relay";

      for (const remoteCompanion of remoteCatalog.companions) {
        if (remoteCompanion.status === "archived") continue;
        let eligible = remoteCompanion.status === "active";
        let ineligibleReason: string | null = eligible
          ? null
          : remoteCompanion.status === "paused"
            ? "Target Companion is paused"
            : "Target Companion workspace is unavailable";
        if (!defaults.allowCrossHostDelegation) {
          eligible = false;
          ineligibleReason = "Local Host allowCrossHostDelegation is disabled";
        } else if (!remoteCatalog.defaults.allowCrossHostDelegation) {
          eligible = false;
          ineligibleReason = `Peer Host ${peer.name} has allowCrossHostDelegation disabled`;
        } else if (remoteCatalog.stale && peerDirectOnline) {
          // Offer a retry, never an old direct grant. Offline client relay
          // still has its own independent authorization and delivery checks.
          eligible = false;
        }
        targets.push({
          catalogUpdatedAt: remoteCatalog.updatedAt,
          catalogStale: remoteCatalog.stale,
          hostId: peer.hostId,
          hostName: peer.name,
          dataEpoch: peer.dataEpoch,
          companionId: remoteCompanion.companionId,
          slug: remoteCompanion.slug,
          name: remoteCompanion.name,
          isPrimary: remoteCompanion.isPrimary,
          status: remoteCompanion.status,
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
    const peer = this.#deps.repo.peerHosts().find((p) => p.hostId === peerHostId);
    if (peer) this.#catalogs?.refresh(peer);
  }

  private resolveFromAttachmentBytes(
    fromCompanionWorkspacePath: string,
    att: NonNullable<CommandOf<"companion.delegate.start">["attachments"]>[number],
  ): { meta: CompanionDelegationAttachment; bytes: Buffer } {
    const safeName = sanitizeLeafName(att.name);
    if (!att.path) {
      throw new CommandError("invalid_input", `Attachment '${safeName}' requires a Companion-relative path`);
    }
    const candidate = resolve(fromCompanionWorkspacePath, att.path);
    const realPath = assertContainedRealPath(fromCompanionWorkspacePath, candidate);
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
    ownerCompanionId: string,
    delegationId: string,
    meta: CompanionDelegationAttachment,
    bytes: Uint8Array,
  ): void {
    const actualSha = sha256Hex(bytes);
    if (actualSha !== meta.sha256 || bytes.byteLength !== meta.sizeBytes) {
      throw new CommandError("integrity_error", `Attachment '${meta.name}' failed sha256 verification`);
    }
    const delivDir = companionDelegationDir(this.#deps.dataDir, ownerCompanionId, delegationId);
    const attDir = join(delivDir, "attachments");
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, sanitizeLeafName(meta.name)), bytes);
  }

  private writeArtifactToDelegation(
    ownerCompanionId: string,
    delegationId: string,
    name: string,
    mime: string,
    bytes: Uint8Array,
    expectedSha256?: string,
    expectedSizeBytes?: number,
    version?: number,
  ): CompanionDelegationArtifact {
    const safeName = sanitizeLeafName(name);
    const actualSha = sha256Hex(bytes);
    if (expectedSha256 && actualSha !== expectedSha256) {
      throw new CommandError("integrity_error", `Artifact '${safeName}' sha256 mismatch`);
    }
    if (expectedSizeBytes !== undefined && bytes.byteLength !== expectedSizeBytes) {
      throw new CommandError("integrity_error", `Artifact '${safeName}' sizeBytes mismatch`);
    }
    const delivDir = companionDelegationDir(this.#deps.dataDir, ownerCompanionId, delegationId);
    const artDir = artifactDirectory(delivDir, version);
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

  private loadRelayAttachmentPayloads(
    fromCompanionId: string,
    delegation: CompanionDelegation,
  ): RelayAttachmentInput[] {
    if (delegation.attachments.length === 0) return [];
    const attDir = join(
      companionDelegationDir(this.#deps.dataDir, fromCompanionId, delegation.delegationId),
      "attachments",
    );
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

  async start(
    cmd: CommandOf<"companion.delegate.start">,
    principal?: CompanionTokenPrincipal,
  ): Promise<CompanionDelegation> {
    if (principal) {
      if (principal.companionId !== cmd.fromCompanionId) {
        throw new CommandError("forbidden", "Companion token does not match fromCompanionId");
      }
      // Zero transitive trust: a delegated session may not spawn further delegations.
      if (principal.role === "delegate") {
        throw new CommandError("forbidden", "Delegate sessions cannot initiate transitive delegations");
      }
    }

    const fromCompanion = this.#deps.registry.getCompanion(cmd.fromCompanionId);
    if (!fromCompanion || fromCompanion.status === "archived") {
      throw new CommandError("not_found", `Source Companion not available: ${cmd.fromCompanionId}`);
    }

    if (cmd.opId) {
      const existingByOp = this.#deps.repo.companionDelegationByOpId(this.#deps.hostId, cmd.fromCompanionId, cmd.opId);
      if (existingByOp) return existingByOp;
    }

    const isLocal = cmd.toCompanion.hostId === this.#deps.hostId;
    const defaults = this.#deps.getDefaults();
    let transportMode: "local" | "peer_direct" | "client_relay";
    if (isLocal) {
      if (cmd.toCompanion.companionId === cmd.fromCompanionId) {
        throw new CommandError("invalid", "A Companion cannot delegate to itself");
      }
      const targetCompanion = this.#deps.registry.checkAvailability(cmd.toCompanion.companionId, {
        throwIfUnavailable: true,
      });
      if (targetCompanion.status !== "active") {
        throw new CommandError(
          "invalid_state",
          `Target Companion is ${targetCompanion.status}: ${cmd.toCompanion.companionId}`,
        );
      }
      transportMode = "local";
    } else {
      if (!defaults.allowCrossHostDelegation) {
        throw new CommandError("forbidden", "Cross-Host delegation is disabled on this Host");
      }
      const peers = this.getPeers();
      const peerRecord: PeerHostSummary | undefined = this.#deps.repo
        .peerHosts()
        .find((p) => p.hostId === cmd.toCompanion.hostId);
      const hasCompanionCap = peers
        ? peers.hasCompanionCapability(cmd.toCompanion.hostId)
        : Boolean(peerRecord?.capabilities.includes("operate"));
      if (peerRecord && peerRecord.enabled && peerRecord.connection === "live" && hasCompanionCap && peers) {
        transportMode = "peer_direct";
      } else {
        transportMode = "client_relay";
      }
    }

    const delegationId = newId("del");
    const ts = this.#now();

    const stagedAttachments: Array<{ meta: CompanionDelegationAttachment; bytes: Buffer }> = [];
    for (const att of cmd.attachments ?? []) {
      stagedAttachments.push(this.resolveFromAttachmentBytes(fromCompanion.workspacePath, att));
    }

    for (const { meta, bytes } of stagedAttachments) {
      this.writeAttachmentToDelegation(cmd.fromCompanionId, delegationId, meta, bytes);
    }

    const delegation: CompanionDelegation = {
      delegationId,
      coordinationId: cmd.coordinationId ?? null,
      fromCompanion: {
        hostId: this.#deps.hostId,
        dataEpoch: this.#deps.dataEpoch,
        companionId: cmd.fromCompanionId,
      },
      toCompanion: {
        hostId: cmd.toCompanion.hostId,
        dataEpoch: cmd.toCompanion.dataEpoch,
        companionId: cmd.toCompanion.companionId,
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
        this.writeAttachmentToDelegation(cmd.toCompanion.companionId, delegationId, meta, bytes);
      }
    }

    this.#deps.repo.write(() => {
      this.#deps.repo.saveCompanionDelegation(delegation, { direction: "outbound", opId: cmd.opId ?? null });
      if (cmd.matterId) {
        const matter = this.#deps.repo.companionMatter(cmd.matterId);
        if (
          matter &&
          matter.companionId === cmd.fromCompanionId &&
          !matter.linkedDelegationIds.includes(delegationId)
        ) {
          this.#deps.repo.saveCompanionMatter({
            ...matter,
            linkedDelegationIds: [...matter.linkedDelegationIds, delegationId],
            updatedAt: ts,
          });
        }
      }
    });

    if (isLocal) {
      const targetDir = companionDelegationDir(this.#deps.dataDir, cmd.toCompanion.companionId, delegationId);
      mkdirSync(targetDir, { recursive: true });
      try {
        this.#deps.dispatcher.enqueueDelegateTurn({
          companionId: cmd.toCompanion.companionId,
          delegationId,
          delegationVersion: delegation.version,
          promptText: `Delegation "${delegation.title}" from ${fromCompanion.slug} (${fromCompanion.companionId}):\n\n${delegation.brief}`,
          delegationDir: targetDir,
          attachments: stagedAttachments.map(({ meta }) => ({
            ...meta,
            path: join(targetDir, "attachments", sanitizeLeafName(meta.name)),
          })),
        });
      } catch (err) {
        const failTs = this.#now();
        const failed: CompanionDelegation = {
          ...delegation,
          status: "failed",
          version: delegation.version + 1,
          resultSummary: err instanceof Error ? err.message : String(err),
          updatedAt: failTs,
          endedAt: failTs,
        };
        this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(failed));
        throw err;
      }
      return delegation;
    }

    if (transportMode === "peer_direct") {
      await this.tryDeliverPeerDirect(delegation);
    }

    return this.#deps.repo.companionDelegation(delegationId) ?? delegation;
  }

  private stopDelivery(id: string, keepAttempts = false) {
    this.#resultLookups.delete(id);
    clearTimeout(this.#retryTimers.get(id));
    this.#retryTimers.delete(id);
    if (!keepAttempts) this.#retryAttempts.delete(id);
    this.#inFlight.get(id)?.controller.abort();
    this.#inFlight.delete(id);
  }

  private async tryDeliverPeerDirect(
    delegation: CompanionDelegation,
    reconcile = false,
    lookupStartedAt?: number,
  ): Promise<void> {
    if (this.#closed) return;
    const id = delegation.delegationId;
    const latest = this.#deps.repo.companionDelegation(id);
    if (
      !latest ||
      latest.transportMode !== "peer_direct" ||
      latest.fromCompanion.hostId !== this.#deps.hostId ||
      latest.fromCompanion.dataEpoch !== this.#deps.dataEpoch ||
      !sameDelegation(latest, delegation) ||
      latest.status !== delegation.status ||
      latest.version !== delegation.version
    )
      return;
    const result = reconcile ? this.#deps.repo.getKv?.<PendingPeerResult>(peerResultKey(id)) : null;
    const receiptOnly = !!result || latest.status !== "pending_delivery" || lookupStartedAt !== undefined;
    // A reconnect may confirm a previously unknown outcome by GET only.
    if (latest.cancelRequested) {
      this.stopDelivery(id);
      this.markCancelledLocal(latest);
      return;
    }
    // IDs are unique in the local store. Bind the flight to its destination,
    // direction (outbound only) and version before the first asynchronous read.
    const active = this.#inFlight.get(id);
    if (active && active.version === latest.version && active.hostId === latest.toCompanion.hostId) return active.task;
    active?.controller.abort();
    clearTimeout(this.#retryTimers.get(id));
    this.#retryTimers.delete(id);
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 30_000).unref();
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    const task = Promise.resolve()
      .then(() =>
        receiptOnly
          ? this.reconcilePeerResult(latest, controller.signal, result?.startedAt ?? lookupStartedAt ?? this.#now())
          : this.deliver(latest, reconcile, controller.signal),
      )
      .finally(() => {
        clearTimeout(deadline);
        if (this.#inFlight.get(id)?.controller === controller) this.#inFlight.delete(id);
      });
    this.#inFlight.set(id, { version: latest.version, hostId: latest.toCompanion.hostId, controller, task });
    await task;
  }

  // Once accepted, even a 404 cannot authorize a second POST or a local delivery failure.
  private async reconcilePeerResult(latest: CompanionDelegation, signal: AbortSignal, startedAt: number) {
    const {
      delegationId: id,
      toCompanion: { hostId, dataEpoch },
    } = latest;
    const peers = this.getPeers();
    const scope = peers?.companionCatalogScope(hostId, dataEpoch);
    if (signal.aborted || !peers || !scope || !this.#deps.getDefaults().allowCrossHostDelegation) return;
    const current = () => {
      if (
        this.#closed ||
        this.#inFlight.get(id)?.controller.signal !== signal ||
        scope !== peers.companionCatalogScope(hostId, dataEpoch) ||
        !this.#deps.getDefaults().allowCrossHostDelegation
      )
        return false;
      const row = this.#deps.repo.companionDelegation(id);
      return (
        row?.version === latest.version &&
        row.status === latest.status &&
        !row.cancelRequested &&
        sameDelegation(row, latest)
      );
    };
    let remote: CompanionDelegation;
    try {
      remote = await peers.getPeerDelegationStatus(hostId, id, signal);
    } catch (error) {
      if (current() && !permanentPeerError(error)) this.schedulePeerRetry(latest, startedAt);
      return;
    }
    if (!current()) return;
    if (signal.aborted) {
      this.schedulePeerRetry(latest, startedAt);
      return;
    }
    if (remote && sameDelegation(latest, remote)) await this.onPeerDelegationUpdate(hostId, remote);
  }

  private async deliver(latest: CompanionDelegation, reconcile: boolean, signal: AbortSignal) {
    const id = latest.delegationId;
    const { hostId, dataEpoch } = latest.toCompanion;
    const peers = this.getPeers();
    const pending = () => {
      if (this.#closed) return false;
      const current = this.#deps.repo.companionDelegation(id);
      return (
        current?.status === "pending_delivery" &&
        !current.cancelRequested &&
        current.version === latest.version &&
        sameDelegation(current, latest) &&
        this.#inFlight.get(id)?.controller.signal === signal
      );
    };
    if (!pending() || signal.aborted) return;
    // After an interrupted POST even a permanent failure reading the receipt
    // cannot establish that the original operation failed.
    let awaitingReceipt = reconcile;
    let requestScope: object | null = null;
    const superseded = () =>
      requestScope !== null &&
      (!this.#deps.getDefaults().allowCrossHostDelegation ||
        requestScope !== peers?.companionCatalogScope(hostId, dataEpoch));
    try {
      if (!peers) throw new CommandError("peer_unavailable", "Peer is unavailable");
      if (!this.#deps.getDefaults().allowCrossHostDelegation)
        throw new CommandError("forbidden", "Cross-Host delegation is disabled on this Host");
      let remote: CompanionDelegation | undefined;
      const originalScope = peers.companionCatalogScope(hostId, dataEpoch);
      if (!originalScope) {
        if (!peers.hasCompanionCapability(hostId)) throw new CommandError("peer_unavailable", "Peer is unavailable");
        throw new CommandError("forbidden", "Peer data epoch changed");
      }
      if (reconcile) {
        // The HTTP relay accepts idempotently by delegation ID. Its original
        // resource is the receipt after a lost response or process restart.
        requestScope = originalScope;
        try {
          remote = await peers.getPeerDelegationStatus(hostId, id, signal);
          if (!remote) throw new CommandError("invalid_input", "Empty peer delegation receipt");
        } catch (error) {
          // A stale 404 is not permission to replay a possibly committed POST.
          if (superseded() || !(error instanceof CommandError && error.code === "not_found")) throw error;
          awaitingReceipt = false;
        }
      }
      if (!remote) {
        signal.throwIfAborted();
        if (!pending()) return;
        if (this.#now() - latest.createdAt >= RETRY_WINDOW_MS) {
          this.endDelivery(latest, "unknown", "Peer delivery could not be confirmed");
          return;
        }
        const scope = await peers.checkCompanionDelivery(hostId, dataEpoch, signal);
        signal.throwIfAborted();
        if (!pending()) return;
        if (
          !this.#deps.getDefaults().allowCrossHostDelegation ||
          !scope ||
          superseded() ||
          scope !== peers.companionCatalogScope(hostId, dataEpoch)
        )
          throw new CommandError("forbidden", "Cross-Host delegation is no longer authorized");
        requestScope = scope;
        const attachments = this.loadRelayAttachmentPayloads(latest.fromCompanion.companionId, latest);
        remote = await peers.relayCompanionDelegation(hostId, { delegation: latest, attachments }, signal);
      }
      if (superseded()) {
        if (pending()) this.endDelivery(latest, "unknown", "Peer delivery could not be confirmed");
        return;
      }
      if (!pending()) {
        // A peer can commit even if cancellation aborted our HTTP response.
        // Reassert a tombstone that raced a still-running remote create.
        if (!this.#closed && remote.status !== "cancelled" && this.#deps.repo.companionDelegation(id)?.cancelRequested)
          await peers.cancelPeerDelegation(hostId, id).catch(() => {});
        return;
      }
      signal.throwIfAborted();
      if (!sameDelegation(latest, remote) || remote.version < latest.version)
        throw new CommandError("invalid_input", "Peer returned a mismatched delegation");
      if (remote.status === "pending_delivery") throw new CommandError("peer_unavailable", "Peer delivery is pending");
      await this.onPeerDelegationUpdate(hostId, remote);
    } catch (err) {
      if (!pending()) return;
      if (superseded()) {
        this.endDelivery(latest, "unknown", "Peer delivery could not be confirmed");
        return;
      }
      if (err instanceof CommandError && permanentPeerError(err)) {
        this.endDelivery(latest, awaitingReceipt ? "unknown" : "failed", err.message);
        return;
      }
      this.schedulePeerRetry(latest);
    }
  }

  private endDelivery(latest: CompanionDelegation, status: "failed" | "unknown", message: string) {
    const ts = this.#now();
    const ended: CompanionDelegation = {
      ...latest,
      status,
      version: latest.version + 1,
      resultSummary: message,
      updatedAt: ts,
      endedAt: ts,
    };
    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(ended));
    this.stopDelivery(latest.delegationId);
    this.scheduleBatchedPrivateWake(ended.fromCompanion.companionId);
  }

  private schedulePeerRetry(latest: CompanionDelegation, resultStartedAt?: number): void {
    const { delegationId } = latest;
    if (this.#closed || this.#retryTimers.has(delegationId)) return;
    const attempt = (this.#retryAttempts.get(delegationId) ?? 0) + 1;
    const remaining = RETRY_WINDOW_MS - (this.#now() - (resultStartedAt ?? latest.createdAt));
    if (attempt > MAX_RETRIES || remaining <= 0) {
      if (resultStartedAt !== undefined) return;
      // Losing the response does not prove failure. Stop automated sends,
      // but still accept a late receipt from the original destination.
      this.endDelivery(latest, "unknown", "Peer delivery could not be confirmed");
      return;
    }
    this.#retryAttempts.set(delegationId, attempt);
    const delayMs = Math.min(
      remaining,
      30_000,
      Math.round(this.#retryBaseMs * 2 ** Math.min(attempt - 1, 7) * (0.75 + Math.random() * 0.5)),
    );
    const timer = setTimeout(() => {
      this.#retryTimers.delete(delegationId);
      void this.tryDeliverPeerDirect(latest, true, resultStartedAt).catch((err) => {
        console.error(`[companion:delegation] peer retry failed (${delegationId}):`, err);
      });
    }, delayMs);
    timer.unref?.();
    this.#retryTimers.set(delegationId, timer);
  }

  /** A fresh SSE snapshot can skip an offline completion. Reconcile active outbound IDs by GET only. */
  resyncPendingDeliveries(peerHostId?: string): void {
    if (this.#closed) return;
    const seen = new Set<string>();
    for (const d of this.#deps.repo.companionDelegations()) {
      if (seen.has(d.delegationId)) continue;
      seen.add(d.delegationId);
      if (d.transportMode !== "peer_direct" || d.fromCompanion.hostId !== this.#deps.hostId) continue;
      if (!["pending_delivery", "accepted", "running", "needs_input", "unknown"].includes(d.status)) continue;
      if (this.#inFlight.has(d.delegationId)) continue;
      if (peerHostId && d.toCompanion.hostId !== peerHostId) continue;
      if (d.status !== "pending_delivery") {
        this.#resultLookups.set(d.delegationId, d);
        continue;
      }
      void this.tryDeliverPeerDirect(d, true).catch((err) => {
        console.error(`[companion:delegation] resync delivery failed (${d.delegationId}):`, err);
      });
    }
    this.drainResultLookups();
  }

  private drainResultLookups() {
    for (const [id, row] of this.#resultLookups) {
      if (this.#activeLookups >= MAX_RESULT_LOOKUPS) break;
      this.#resultLookups.delete(id);
      this.#activeLookups++;
      void this.tryDeliverPeerDirect(row, true)
        .catch((err) => console.error(`[companion:delegation] result lookup failed (${id}):`, err))
        .finally(() => {
          this.#activeLookups--;
          this.drainResultLookups();
        });
    }
  }

  private markCancelledLocal(
    existing: CompanionDelegation,
    confirm?: (delegation: CompanionDelegation) => void,
  ): CompanionDelegation {
    const ts = this.#now();
    const updated: CompanionDelegation = {
      ...existing,
      cancelRequested: true,
      status: "cancelled",
      version: existing.version + 1,
      updatedAt: ts,
      endedAt: ts,
    };
    const { repo } = this.#deps;
    repo.write(() => {
      repo.saveCompanionDelegation(updated);
      const base = this.relayTurnId(existing.delegationId);
      for (const id of [base, this.replyTurnId(base, existing.version)]) {
        const turn = repo.companionTurn(id);
        if (turn?.status === "queued" && turn.startedAt === null) {
          repo.saveCompanionTurn({ ...turn, status: "cancelled", endedAt: ts }, { emit: false });
        }
      }
      // Staged relay retries must see the cancellation even if the Host exits
      // while the dispatcher is stopping an active session after this commit.
      confirm?.(updated);
      repo.afterCommit(() => this.#uploads.cancelDelegation(existing.delegationId));
    });
    return updated;
  }

  async cancel(
    cmd: CommandOf<"companion.delegate.cancel">,
    confirm?: (delegation: CompanionDelegation) => void,
  ): Promise<CompanionDelegation> {
    const existing = this.#deps.repo.companionDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (
      existing.fromCompanion.companionId !== cmd.companionId &&
      existing.toCompanion.companionId !== cmd.companionId
    ) {
      throw new CommandError("forbidden", "Delegation does not belong to specified Companion");
    }
    if (existing.status === "completed" || existing.status === "failed" || existing.status === "cancelled") {
      return existing;
    }

    const ts = this.#now();
    if (existing.toCompanion.hostId === this.#deps.hostId) {
      const updated = this.markCancelledLocal(existing, confirm);
      await this.#deps.dispatcher.cancelDelegateTurns(existing.delegationId);
      if (existing.fromCompanion.hostId === this.#deps.hostId) {
        this.scheduleBatchedPrivateWake(existing.fromCompanion.companionId);
      }
      return updated;
    }

    // Origin Host cancelling remote delegation: record cancelRequested tombstone first.
    const tombstoned: CompanionDelegation = {
      ...existing,
      cancelRequested: true,
      status: "cancelled",
      version: existing.version + 1,
      updatedAt: ts,
      endedAt: ts,
    };
    const { repo } = this.#deps;
    repo.write(() => {
      repo.saveCompanionDelegation(tombstoned);
      repo.afterCommit(() => this.#uploads.cancelDelegation(existing.delegationId));
      const key = peerResultKey(existing.delegationId);
      if (repo.getKv?.(key)) repo.setKv?.(key, null, ts);
    });
    this.stopDelivery(existing.delegationId);

    if (existing.transportMode === "peer_direct") {
      const peers = this.getPeers();
      await peers?.cancelPeerDelegation(existing.toCompanion.hostId, existing.delegationId).catch(() => {});
    }
    return tombstoned;
  }

  async reply(cmd: CommandOf<"companion.delegate.reply">): Promise<CompanionDelegation> {
    const existing = this.#deps.repo.companionDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (
      existing.fromCompanion.companionId !== cmd.companionId &&
      existing.toCompanion.companionId !== cmd.companionId
    ) {
      throw new CommandError("forbidden", "Delegation does not belong to specified Companion");
    }
    if (existing.status !== "needs_input") {
      throw new CommandError("invalid_state", `Delegation is in status '${existing.status}', expected 'needs_input'`);
    }

    const { repo, dispatcher, hostId } = this.#deps;
    const local = existing.toCompanion.hostId === hostId;
    if (!local && existing.transportMode === "peer_direct") {
      const peers = this.getPeers();
      if (!peers) throw new CommandError("invalid_state", "Peer delegation transport is unavailable");
      const { hostId, dataEpoch } = existing.toCompanion;
      const scope = peers.companionCatalogScope(hostId, dataEpoch);
      if (!scope || !this.#deps.getDefaults().allowCrossHostDelegation)
        throw new CommandError("forbidden", "Cross-Host delegation is no longer authorized");
      const checkReply = () => {
        if (this.#closed) throw new CommandError("invalid_state", "Delegation service closed while replying");
        if (
          !this.#deps.getDefaults().allowCrossHostDelegation ||
          scope !== peers.companionCatalogScope(hostId, dataEpoch)
        )
          throw new CommandError("outcome_unknown", "Peer delivery could not be confirmed");
      };
      try {
        await peers.replyPeerDelegation(hostId, existing.delegationId, cmd.text);
      } catch (error) {
        checkReply();
        throw error;
      }
      checkReply();
    }

    // While the HTTP reply was in flight a newer receipt or cancellation may
    // already have arrived via SSE. Never publish the snapshot from before it.
    const current = repo.companionDelegation(cmd.delegationId);
    if (!current || !sameDelegation(existing, current))
      throw new CommandError("conflict", "Delegation changed while replying");
    if (current.cancelRequested || current.status !== "needs_input" || current.version !== existing.version)
      return current;
    const updated: CompanionDelegation = {
      ...current,
      status: "running",
      version: current.version + 1,
      needsInputPrompt: cmd.text,
      updatedAt: this.#now(),
      endedAt: null,
    };
    if (local) {
      const target = this.#deps.registry.checkAvailability(updated.toCompanion.companionId, {
        throwIfUnavailable: true,
      });
      if (target.status !== "active")
        throw new CommandError("invalid_state", `Target Companion is ${target.status}: ${target.companionId}`);
      const input = this.replyTurnInput(updated);
      mkdirSync(input.delegationDir, { recursive: true });
      const base = this.relayTurnId(updated.delegationId);
      dispatcher.enqueueDelegateTurn(input, {
        turnId: this.replyTurnId(base, updated.version),
        accept: () => {
          const latest = repo.companionDelegation(updated.delegationId);
          if (latest?.version !== current.version || latest.status !== "needs_input" || latest.cancelRequested)
            throw new CommandError("conflict", "Delegation changed before enqueue");
          if (!repo.setKv || !repo.getKv) throw new CommandError("invalid_state", "Durable dispatch unavailable");
          // Only one current reply per delegation. Keep the inbound ownership
          // record intact; the prompt itself already lives in the delegation.
          repo.setKv(
            `companion.relay.reply.${base}`,
            { delegationId: updated.delegationId, version: updated.version },
            updated.updatedAt,
          );
          repo.saveCompanionDelegation(updated);
        },
      });
    } else {
      repo.write(() => repo.saveCompanionDelegation(updated));
    }
    return updated;
  }

  async report(
    cmd: CommandOf<"companion.delegate.report">,
    principal?: CompanionTokenPrincipal,
  ): Promise<CompanionDelegation> {
    if (
      !principal ||
      principal.role !== "delegate" ||
      principal.companionId !== cmd.companionId ||
      principal.delegationId !== cmd.delegationId
    ) {
      throw new CommandError("forbidden", "companion.delegate.report requires a matching delegate CompanionToken");
    }

    const existing = this.#deps.repo.companionDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (existing.toCompanion.companionId !== cmd.companionId || existing.toCompanion.hostId !== this.#deps.hostId) {
      throw new CommandError("forbidden", "Delegation target does not match this Companion/Host");
    }
    if (existing.cancelRequested || existing.status === "cancelled") {
      return existing.status === "cancelled" ? existing : this.markCancelledLocal(existing);
    }

    if (existing.status !== "running") throw new CommandError("invalid_state", "Delegate turn already reported");
    const base = this.relayTurnId(existing.delegationId);
    const reply = this.#deps.repo.getKv?.<Pick<RelayDispatch, "delegationId" | "version">>(
      `companion.relay.reply.${base}`,
    );
    if (
      reply &&
      (reply.delegationId !== existing.delegationId ||
        reply.version !== existing.version ||
        principal.turnId !== this.replyTurnId(base, reply.version))
    ) {
      throw new CommandError("invalid_state", "Delegate report belongs to an earlier turn");
    }

    const targetCompanion = this.#deps.registry.requireCompanion(cmd.companionId);
    const delivDir = companionDelegationDir(this.#deps.dataDir, cmd.companionId, cmd.delegationId);
    const companionRootDir = targetCompanion.workspacePath;
    const savedArtifacts: CompanionDelegationArtifact[] = [];

    for (const art of cmd.artifacts ?? []) {
      const safeName = sanitizeLeafName(art.name);
      let srcRealPath: string;
      if (art.path) {
        const candidateFromDeliv = resolve(delivDir, art.path);
        const candidateFromCompanion = resolve(companionRootDir, art.path);
        if (existsSync(candidateFromDeliv)) {
          srcRealPath = assertContainedRealPath(delivDir, candidateFromDeliv);
        } else {
          srcRealPath = assertContainedRealPath(companionRootDir, candidateFromCompanion);
        }
      } else {
        srcRealPath = assertContainedRealPath(delivDir, join(delivDir, safeName));
      }
      const bytes = readFileSync(srcRealPath);
      const saved = this.writeArtifactToDelegation(
        cmd.companionId,
        cmd.delegationId,
        safeName,
        art.mime,
        bytes,
        art.sha256,
        art.sizeBytes,
        existing.resultArtifacts.length ? existing.version + 1 : undefined,
      );
      savedArtifacts.push(saved);
    }

    const ts = this.#now();
    const updated: CompanionDelegation = {
      ...existing,
      status: cmd.status,
      version: existing.version + 1,
      resultSummary: cmd.summary,
      needsInputPrompt: cmd.status === "needs_input" ? (cmd.needsInputPrompt ?? cmd.summary) : null,
      resultArtifacts: savedArtifacts.length > 0 ? savedArtifacts : existing.resultArtifacts,
      updatedAt: ts,
      endedAt: cmd.status === "needs_input" ? null : ts,
    };

    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(updated));

    if (updated.fromCompanion.hostId === this.#deps.hostId) {
      this.scheduleBatchedPrivateWake(updated.fromCompanion.companionId);
    }
    return updated;
  }

  private replyTurnInput(d: CompanionDelegation) {
    const companionId = d.toCompanion.companionId;
    return {
      companionId,
      delegationId: d.delegationId,
      delegationVersion: d.version,
      promptText: `User/Caller reply to your question:\n${d.needsInputPrompt}`,
      delegationDir: companionDelegationDir(this.#deps.dataDir, companionId, d.delegationId),
    };
  }

  private replyTurnId(base: string, version: number): string {
    return `${base}-reply-${version}`;
  }

  // The stable path-safe base also scopes recovery to this Host and data epoch.
  private relayTurnId(delegationId: string): string {
    const scope = JSON.stringify([this.#deps.hostId, this.#deps.dataEpoch, delegationId]);
    return `cturn-relay-${sha256Hex(Buffer.from(scope))}`;
  }

  private checkRelayOwner(delegationId: string, owner?: string): void {
    const key = `companion.relay.dispatch.${this.relayTurnId(delegationId)}`;
    const dispatch = this.#deps.repo.getKv?.<RelayDispatch>(key);
    if (dispatch && dispatch.ownerHash !== ownerHash(owner))
      throw new CommandError("forbidden", "Relay operator mismatch");
  }

  private saveInbound(d: CompanionDelegation, owner: string | undefined, turnId: string) {
    const { repo } = this.#deps;
    if (!repo.setKv || !repo.getKv) throw new CommandError("invalid_state", "Durable dispatch unavailable");
    repo.saveCompanionDelegation(d, { direction: "inbound" });
    repo.setKv(
      `companion.relay.dispatch.${turnId}`,
      { delegationId: d.delegationId, version: d.version, ownerHash: ownerHash(owner) } satisfies RelayDispatch,
      d.updatedAt,
    );
  }

  private relayTurnInput(d: CompanionDelegation) {
    const companionId = d.toCompanion.companionId;
    const delegationDir = companionDelegationDir(this.#deps.dataDir, companionId, d.delegationId);
    return {
      companionId,
      delegationId: d.delegationId,
      delegationVersion: d.version,
      promptText: `Cross-Host delegation "${d.title}" from ${d.fromCompanion.companionId}@${d.fromCompanion.hostId}:\n\n${d.brief}`,
      delegationDir,
      attachments: d.attachments.map((meta) => ({
        ...meta,
        path: join(delegationDir, "attachments", sanitizeLeafName(meta.name)),
      })),
    };
  }

  /** Called inside dispatcher recovery. Only a committed, never-started turn can be replayed. */
  recoverRelayTurn(turn: CompanionTurn) {
    const { repo, hostId, dataEpoch, registry } = this.#deps;
    if (!turn.turnId.startsWith("cturn-relay-")) return null;
    const base = turn.turnId.replace(/-reply-\d+$/, "");
    const reply = base !== turn.turnId;
    const dispatch = repo.getKv?.<Pick<RelayDispatch, "delegationId" | "version">>(
      `companion.relay.${reply ? "reply" : "dispatch"}.${base}`,
    );
    if (!dispatch || this.relayTurnId(dispatch.delegationId) !== base) return null;
    if (reply && this.replyTurnId(base, dispatch.version) !== turn.turnId) return null;
    const d = repo.companionDelegation(dispatch.delegationId);
    if (
      !d ||
      d.version !== dispatch.version ||
      d.status !== "running" ||
      d.cancelRequested ||
      d.toCompanion.companionId !== turn.companionId ||
      d.toCompanion.hostId !== hostId ||
      d.toCompanion.dataEpoch !== dataEpoch ||
      (reply && d.needsInputPrompt === null) ||
      (d.fromCompanion.hostId === hostId && (!reply || d.fromCompanion.dataEpoch !== dataEpoch))
    )
      return null;
    const unstarted = turn.status === "queued" && turn.startedAt === null && turn.endedAt === null;
    if (
      unstarted &&
      (d.fromCompanion.hostId === hostId || this.#deps.getDefaults().allowCrossHostDelegation) &&
      registry.getCompanion(turn.companionId)?.status === "active"
    ) {
      return reply ? this.replyTurnInput(d) : this.relayTurnInput(d);
    }
    const ts = this.#now();
    repo.saveCompanionDelegation({
      ...d,
      status: unstarted ? "failed" : "unknown",
      version: d.version + 1,
      resultSummary: unstarted ? "Relay target unavailable on restart" : "Host restarted during delegate execution",
      updatedAt: ts,
      endedAt: ts,
    });
    return null;
  }

  /** Host B accepts a cross-Host delegation (via peer_direct HTTP or client_relay command). */
  async relayAccept(
    cmd: CommandOf<"companion.delegate.relayAccept">,
    owner?: string,
    confirm?: (d: CompanionDelegation) => void,
    check?: () => void,
  ): Promise<CompanionDelegation> {
    const defaults = this.#deps.getDefaults();
    if (!defaults.allowCrossHostDelegation) {
      throw new CommandError("forbidden", "Cross-Host delegation is disabled on this target Host");
    }

    const incoming = cmd.delegation;
    if (!relayLeaf(incoming.delegationId) || !relayLeaf(incoming.toCompanion.companionId))
      throw new CommandError("invalid_input", "Invalid relay target");
    assertRelayNames(incoming.attachments);
    if (incoming.toCompanion.hostId !== this.#deps.hostId) {
      throw new CommandError(
        "invalid_input",
        `Target hostId '${incoming.toCompanion.hostId}' does not match this Host`,
      );
    }
    if (incoming.toCompanion.dataEpoch !== this.#deps.dataEpoch || incoming.fromCompanion.hostId === this.#deps.hostId)
      throw new CommandError("forbidden", "Relay Host identity mismatch");
    const targetCompanion = this.#deps.registry.checkAvailability(incoming.toCompanion.companionId, {
      throwIfUnavailable: true,
    });
    if (targetCompanion.status !== "active") {
      throw new CommandError(
        "invalid_state",
        `Target Companion is ${targetCompanion.status}: ${incoming.toCompanion.companionId}`,
      );
    }

    const { repo, dispatcher } = this.#deps;
    const turnId = this.relayTurnId(incoming.delegationId);
    const existing = repo.companionDelegation(incoming.delegationId);
    if (existing) {
      if (!sameDelegation(existing, incoming)) throw new CommandError("conflict", "Relay identity mismatch");
      this.checkRelayOwner(incoming.delegationId, owner);
      if (incoming.cancelRequested && (existing.status === "running" || existing.status === "needs_input")) {
        return this.cancel(
          {
            type: "companion.delegate.cancel",
            commandId: cmd.commandId,
            companionId: targetCompanion.companionId,
            delegationId: incoming.delegationId,
          },
          confirm,
        );
      }
      if (existing.status !== "pending_delivery" && existing.status !== "accepted") return existing;
    }
    const cancelledEarly = () => this.earlyCancelled(incoming.delegationId, targetCompanion.companionId, owner);
    if (existing?.cancelRequested || incoming.cancelRequested || cancelledEarly()) {
      const ts = this.#now();
      const cancelled: CompanionDelegation = {
        ...(existing ?? incoming),
        cancelRequested: true,
        status: "cancelled",
        version: Math.max(existing?.version ?? 1, incoming.version) + 1,
        updatedAt: ts,
        endedAt: ts,
      };
      repo.write(() => {
        this.saveInbound(cancelled, owner, turnId);
        confirm?.(cancelled);
      });
      await this.discardCancelledUpload(incoming.delegationId, owner, targetCompanion.companionId);
      return cancelled;
    }

    const delivDir = companionDelegationDir(this.#deps.dataDir, targetCompanion.companionId, incoming.delegationId);
    if (cmd.relayUploadId && (!owner || cmd.attachments?.length || incoming.transportMode !== "client_relay"))
      throw new CommandError("invalid_input", "Invalid staged delegation");
    if (!cmd.relayUploadId) {
      mkdirSync(delivDir, { recursive: true });
      const supplied = cmd.attachments ?? [];
      assertRelayNames(supplied);
      const toWrite = new Map<string, Buffer>();
      for (const inline of supplied) {
        if (!incoming.attachments.some((expected) => sameFile(expected, inline)))
          throw new CommandError("integrity_error", "Unexpected attachment or metadata mismatch");
        toWrite.set(inline.name, verifiedInline(inline));
      }
      // Validate the whole batch before installing any file. A retry may only reuse identical bytes.
      for (const expected of incoming.attachments) {
        const path = join(delivDir, "attachments", expected.name);
        if (existsSync(path)) {
          this.verifyStagedAttachment(delivDir, expected);
          toWrite.delete(expected.name);
        } else if (!toWrite.has(expected.name)) {
          throw new CommandError("invalid_input", "Missing relay attachment payload");
        }
      }
      for (const [name, bytes] of toWrite) this.installRelayAttachment(delivDir, name, bytes);
    }

    const ts = this.#now();
    const accepted: CompanionDelegation = {
      ...incoming,
      status: "running",
      version: Math.max(incoming.version, 2),
      updatedAt: ts,
      endedAt: null,
    };
    const save = () => {
      dispatcher.enqueueDelegateTurn(this.relayTurnInput(accepted), {
        turnId,
        accept: () => {
          // Upload verification can yield to a cancellation or another receiver.
          if (cancelledEarly()) throw new CommandError("invalid_state", "Cancelled delegation");
          const current = repo.companionDelegation(accepted.delegationId);
          if (current?.version !== existing?.version || current?.status !== existing?.status)
            throw new CommandError("conflict", "Delegation changed during upload");
          this.saveInbound(accepted, owner, turnId);
          confirm?.(accepted);
        },
      });
    };
    if (cmd.relayUploadId && owner) {
      const manifest = RelayUploadManifest.parse({ ...incoming, direction: "accept", files: incoming.attachments });
      const uploadId = cmd.relayUploadId;
      try {
        await this.#transferOwner.run({ owner, check }, () =>
          this.#uploads.commit(owner, uploadId, manifest, join(delivDir, "attachments"), save),
        );
      } catch (error) {
        // A concurrent cancellation can retire the upload before commit opens it.
        // Report the durable outcome only for this operator and target.
        if (
          error instanceof CommandError &&
          (error.code === "not_found" || error.code === "conflict") &&
          cancelledEarly()
        )
          throw new CommandError("invalid_state", "Cancelled delegation");
        throw error;
      }
    } else save();
    return accepted;
  }

  /** Host A receives a client-relayed result from Host B and schedules batched P2 wake. */
  async relayDeliverResult(
    cmd: CommandOf<"companion.delegate.relayDeliverResult">,
    owner?: string,
    confirm?: (d: CompanionDelegation) => void,
    check?: () => void,
  ): Promise<CompanionDelegation> {
    const existing = this.#deps.repo.companionDelegation(cmd.delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${cmd.delegationId}`);
    if (existing.fromCompanion.hostId !== this.#deps.hostId) {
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

    const savedArtifacts: CompanionDelegationArtifact[] = [];
    const root = companionDelegationDir(this.#deps.dataDir, existing.fromCompanion.companionId, existing.delegationId);
    const nextVersion = Math.max(existing.version + 1, cmd.version);
    const resultVersion = existing.resultArtifacts.length ? nextVersion : undefined;
    const outDir = artifactDirectory(root, resultVersion);
    if (cmd.relayUploadId && (!owner || existing.transportMode !== "client_relay" || !cmd.resultArtifacts?.length))
      throw new CommandError("invalid_input", "Invalid staged result");
    const artifacts = cmd.resultArtifacts ?? [];
    assertRelayNames(artifacts);
    const inline = new Map<string, Buffer>();
    const retained = new Map<string, CompanionDelegationArtifact>();
    for (const art of artifacts) {
      if (cmd.relayUploadId) continue;
      if (art.contentBase64 !== undefined) {
        inline.set(art.name, verifiedInline({ ...art, contentBase64: art.contentBase64 }));
        continue;
      }
      // A remote path is never authority. A reference must already belong to this exact delegation.
      const known = existing.resultArtifacts.find((item) => sameFile(item, art));
      if (!known || (art.immutableRelPath !== undefined && art.immutableRelPath !== known.immutableRelPath))
        throw new CommandError("integrity_error", "Result reference is not available on this Host");
      const path = storedArtifactPath(this.#deps.dataDir, root, known);
      retained.set(art.name, known);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size !== art.sizeBytes)
        throw new CommandError("integrity_error", "Stored result size mismatch");
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      if (hash.digest("hex") !== art.sha256) throw new CommandError("integrity_error", "Stored result hash mismatch");
      const current = this.#deps.repo.companionDelegation(existing.delegationId);
      if (
        current?.version !== existing.version ||
        current.status !== existing.status ||
        current.cancelRequested ||
        this.#closed
      )
        throw new CommandError("conflict", "Delegation changed during result verification");
    }
    for (const art of artifacts) {
      if (cmd.relayUploadId) {
        if (art.contentBase64 !== undefined) throw new CommandError("invalid_input", "Unexpected inline result");
        const { name, mime, sizeBytes, sha256 } = art;
        savedArtifacts.push({
          name,
          mime,
          sizeBytes,
          sha256,
          immutableRelPath: relative(this.#deps.dataDir, join(outDir, sanitizeLeafName(name))).replaceAll("\\", "/"),
        });
        continue;
      }
      const bytes = inline.get(art.name);
      if (!bytes) {
        const saved = retained.get(art.name);
        if (!saved) throw new CommandError("integrity_error", "No verified local result");
        savedArtifacts.push(saved);
        continue;
      }
      savedArtifacts.push(
        this.writeArtifactToDelegation(
          existing.fromCompanion.companionId,
          existing.delegationId,
          art.name,
          art.mime,
          bytes,
          art.sha256,
          art.sizeBytes,
          resultVersion,
        ),
      );
    }

    const ts = this.#now();
    const updated: CompanionDelegation = {
      ...existing,
      status: cmd.status,
      version: nextVersion,
      resultSummary: cmd.resultSummary ?? existing.resultSummary,
      needsInputPrompt: cmd.status === "needs_input" ? (cmd.needsInputPrompt ?? existing.needsInputPrompt) : null,
      resultArtifacts: savedArtifacts.length > 0 ? savedArtifacts : existing.resultArtifacts,
      updatedAt: ts,
      endedAt: cmd.status === "needs_input" ? null : ts,
    };

    const save = () =>
      this.#deps.repo.write(() => {
        this.#deps.repo.saveCompanionDelegation(updated);
        confirm?.(updated);
      });
    if (cmd.relayUploadId && owner) {
      const manifest = RelayUploadManifest.parse({
        ...existing,
        version: cmd.version,
        direction: "result",
        files: savedArtifacts,
      });
      const uploadId = cmd.relayUploadId;
      await this.#transferOwner.run({ owner, check }, () =>
        this.#uploads.commit(owner, uploadId, manifest, outDir, () => {
          const current = this.#deps.repo.companionDelegation(existing.delegationId);
          if (current?.version !== existing.version || current.status !== existing.status)
            throw new CommandError("conflict", "Delegation changed during upload");
          save();
        }),
      );
    } else save();

    if (
      updated.status === "completed" ||
      updated.status === "failed" ||
      updated.status === "needs_input" ||
      updated.status === "cancelled"
    ) {
      this.scheduleBatchedPrivateWake(updated.fromCompanion.companionId);
    }
    return updated;
  }

  /** Called when Peer Host emits `companion.delegation.upserted` over Peer SSE (`peer_direct`). */
  async onPeerDelegationUpdate(peerHostId: string, remote: CompanionDelegation, eventScope?: object): Promise<void> {
    const { repo } = this.#deps;
    const id = remote.delegationId;
    const existing = repo.companionDelegation(id);
    if (!existing) return;
    if (
      this.#closed ||
      existing.transportMode !== "peer_direct" ||
      existing.fromCompanion.hostId !== this.#deps.hostId ||
      existing.fromCompanion.dataEpoch !== this.#deps.dataEpoch ||
      existing.toCompanion.hostId !== peerHostId ||
      !Number.isSafeInteger(remote.version) ||
      !sameDelegation(existing, remote)
    )
      return;

    // Even a receipt without artifacts can publish a result and trigger a wake.
    const peers = this.getPeers();
    const scope = peers?.companionCatalogScope(peerHostId, existing.toCompanion.dataEpoch);
    if (!peers || !scope || (eventScope && scope !== eventScope) || !this.#deps.getDefaults().allowCrossHostDelegation)
      return;
    if (existing.cancelRequested && remote.status !== "cancelled") {
      await peers.cancelPeerDelegation(peerHostId, remote.delegationId).catch(() => {});
      return;
    }

    if (remote.status === "pending_delivery") return;
    // Recheck against this receipt after each asynchronous download. An
    // intermediate "running" event must not invalidate a newer completion.
    const canApply = (row: CompanionDelegation | null | undefined): row is CompanionDelegation =>
      !!row &&
      !this.#closed &&
      !row.cancelRequested &&
      sameDelegation(row, remote) &&
      row.status !== "completed" &&
      row.status !== "failed" &&
      row.status !== "cancelled" &&
      (remote.version > row.version ||
        (remote.version === row.version &&
          row.status !== remote.status &&
          (row.status === "pending_delivery" || row.status === "unknown")));
    if (!canApply(existing)) return;
    const receiving = this.#inFlight.get(id)?.receiptVersion;
    if (receiving !== undefined && receiving >= remote.version) return;
    const key = peerResultKey(id);
    const pending = repo.getKv?.<PendingPeerResult>(key);
    if (pending && pending.version > remote.version) return;
    const retry = pending?.version === remote.version ? pending : null;
    if (retry && retry.fingerprint !== resultFingerprint(remote)) return;
    this.stopDelivery(id, !!retry);

    const localArtifacts: CompanionDelegationArtifact[] = [];
    if (remote.status !== "cancelled" && remote.resultArtifacts.length > 0) {
      // Record acceptance before the first GET. Never publish a peer path or
      // re-POST after a crash, even when the original acknowledgement was lost.
      const startedAt = retry?.startedAt ?? this.#now();
      if (!retry) {
        const marker: PendingPeerResult = {
          version: remote.version,
          fingerprint: resultFingerprint(remote),
          startedAt,
        };
        repo.write(() => {
          if (!repo.setKv || !repo.getKv)
            throw new CommandError("invalid_state", "Durable result recovery unavailable");
          repo.setKv(key, marker, startedAt);
        });
      }
      const authorized = () =>
        this.#deps.getDefaults().allowCrossHostDelegation &&
        scope === peers.companionCatalogScope(peerHostId, existing.toCompanion.dataEpoch);
      // Keep the receipt in the same slot until all artifacts have arrived.
      // Reconnects and duplicate HTTP/SSE updates cannot start a second copy.
      const controller = new AbortController();
      const { signal } = controller;
      const task = (async () => {
        assertRelayNames(remote.resultArtifacts);
        const root = companionDelegationDir(this.#deps.dataDir, existing.fromCompanion.companionId, id);
        for (const art of remote.resultArtifacts) {
          if (!art.sha256 || !Number.isSafeInteger(art.sizeBytes) || art.sizeBytes < 0)
            throw new CommandError("integrity_error", "Invalid peer artifact metadata");
          // After an interrupted batch, reuse only locally verified bytes for this exact receipt.
          const path = join(artifactDirectory(root, remote.version), art.name);
          if (retry && existsSync(path)) {
            const matches = await matchesPeerArtifact(root, path, art, signal);
            if (signal.aborted || !authorized() || !canApply(repo.companionDelegation(id))) return;
            if (matches) {
              const { name, mime, sizeBytes, sha256 } = art;
              localArtifacts.push({
                name,
                mime,
                sizeBytes,
                sha256,
                immutableRelPath: relative(this.#deps.dataDir, path).replaceAll("\\", "/"),
              });
              continue;
            }
          }
          const downloaded = await peers.downloadPeerDelegationArtifact(peerHostId, id, art.name, signal);
          if (signal.aborted || !authorized() || !canApply(repo.companionDelegation(id))) return;
          localArtifacts.push(
            this.writeArtifactToDelegation(
              existing.fromCompanion.companionId,
              id,
              art.name,
              art.mime,
              downloaded.bytes,
              art.sha256,
              art.sizeBytes,
              remote.version,
            ),
          );
        }
      })();
      this.#inFlight.set(id, {
        hostId: peerHostId,
        version: existing.version,
        receiptVersion: remote.version,
        controller,
        task,
      });
      try {
        await task;
        if (signal.aborted || !authorized() || localArtifacts.length !== remote.resultArtifacts.length) return;
      } catch (err) {
        if (signal.aborted || !authorized()) return;
        const current = repo.companionDelegation(id);
        if (!canApply(current)) return;
        if (!permanentPeerError(err)) {
          this.schedulePeerRetry(current, startedAt);
          return;
        }
        if (current.status === "pending_delivery")
          this.endDelivery(current, "unknown", "Could not verify peer result artifacts");
        throw err;
      } finally {
        if (this.#inFlight.get(id)?.controller === controller) this.#inFlight.delete(id);
      }
    }

    // A cancellation or newer SSE receipt can win while artifacts are in flight.
    const current = repo.companionDelegation(id);
    if (!canApply(current)) return;
    const updated: CompanionDelegation = {
      ...current,
      status: remote.status,
      version: remote.version,
      resultSummary: remote.resultSummary,
      needsInputPrompt: remote.needsInputPrompt,
      resultArtifacts: localArtifacts.length > 0 ? localArtifacts : current.resultArtifacts,
      updatedAt: this.#now(),
      endedAt: remote.endedAt,
    };
    repo.write(() => {
      repo.saveCompanionDelegation(updated);
      if (pending || localArtifacts.length > 0) repo.setKv?.(key, null, updated.updatedAt);
    });
    this.#retryAttempts.delete(id);

    if (
      updated.status === "completed" ||
      updated.status === "failed" ||
      updated.status === "needs_input" ||
      updated.status === "cancelled"
    ) {
      this.scheduleBatchedPrivateWake(updated.fromCompanion.companionId);
    }
  }

  private scheduleBatchedPrivateWake(fromCompanionId: string): void {
    if (this.#closed || this.#wakeTimers.has(fromCompanionId)) return;
    const timer = setTimeout(() => {
      this.#wakeTimers.delete(fromCompanionId);
      try {
        this.flushBatchedPrivateWake(fromCompanionId);
      } catch (err) {
        console.error(`[companion:delegation] batched wake failed (${fromCompanionId}):`, err);
      }
    }, this.#wakeCoalesceMs);
    timer.unref?.();
    this.#wakeTimers.set(fromCompanionId, timer);
  }

  onDelegateTurnFinished(
    delegationId: string,
    status: CompanionTurn["status"],
    error: string | null,
    version?: number,
  ): void {
    if (this.#closed) return;
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing) return;
    // A needs_input reply may already have started a new generation before
    // the reporting turn finishes unwinding. Only its own turn can fail it.
    if (version !== undefined && existing.version !== version && !existing.cancelRequested) return;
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
      if (cancelled.fromCompanion.hostId === this.#deps.hostId) {
        this.scheduleBatchedPrivateWake(cancelled.fromCompanion.companionId);
      }
      return;
    }
    const summary =
      status === "failed" || status === "unknown"
        ? (error ?? "Delegate turn ended with failure")
        : "Delegate turn finished without calling companion.delegate.report";
    const failed: CompanionDelegation = {
      ...existing,
      status: "failed",
      version: existing.version + 1,
      resultSummary: summary,
      updatedAt: ts,
      endedAt: ts,
    };
    this.#deps.repo.write(() => this.#deps.repo.saveCompanionDelegation(failed));
    if (failed.fromCompanion.hostId === this.#deps.hostId) {
      this.scheduleBatchedPrivateWake(failed.fromCompanion.companionId);
    }
  }

  flushBatchedPrivateWake(fromCompanionId: string): void {
    const rawCompanion = this.#deps.registry.getCompanion(fromCompanionId);
    if (!rawCompanion || rawCompanion.status !== "active") return;
    let companion: CompanionSummary | ReturnType<CompanionRegistryService["checkAvailability"]>;
    try {
      companion = this.#deps.registry.checkAvailability(fromCompanionId, { throwIfUnavailable: false });
    } catch {
      return;
    }
    if (companion.status !== "active") return;

    const delegations = this.#deps.repo
      .companionDelegations(fromCompanionId)
      .filter(
        (d) =>
          d.fromCompanion.hostId === this.#deps.hostId &&
          d.fromCompanion.companionId === fromCompanionId &&
          d.wakeDispatchedVersion < d.version &&
          (d.status === "completed" ||
            d.status === "failed" ||
            d.status === "needs_input" ||
            d.status === "cancelled" ||
            d.status === "unknown"),
      );
    if (delegations.length === 0) return;

    const lines = delegations.map((d) => {
      const companionObj =
        d.toCompanion.hostId === this.#deps.hostId ? this.#deps.registry.getCompanion(d.toCompanion.companionId) : null;
      const targetLabel = `${companionObj?.slug ?? d.toCompanion.companionId}@${d.toCompanion.hostId}`;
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
        companionId: fromCompanionId,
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
        this.#deps.repo.saveCompanionDelegation({
          ...d,
          wakeDispatchedVersion: d.version,
          updatedAt: ts,
        });
      }
    });
  }

  // ── HTTP / Relay Helpers ──────────────────────────────────────────────────────

  private cancelKey(delegationId: string, companionId: string | undefined, owner: string | undefined) {
    const { hostId, dataEpoch } = this.#deps;
    const scope = JSON.stringify([hostId, dataEpoch, owner, companionId, delegationId]);
    return `companion.relay.cancel.${sha256Hex(Buffer.from(scope))}`;
  }

  private earlyCancelled(delegationId: string, companionId: string, owner?: string): boolean {
    const { repo } = this.#deps;
    // The original peer endpoint identifies the delegation without a Companion id.
    return (
      repo.getKv?.(this.cancelKey(delegationId, companionId, owner)) === true ||
      repo.getKv?.(this.cancelKey(delegationId, undefined, owner)) === true
    );
  }

  private async discardCancelledUpload(delegationId: string, owner?: string, companionId?: string) {
    if (!owner) return;
    const { hostId, dataEpoch } = this.#deps;
    // The cancellation is already durable. A failed cleanup must not undo its
    // receipt. The transfer store also reconciles expired sessions at startup.
    await this.#uploads
      .cancelInbound(delegationId, owner, { hostId, dataEpoch, ...(companionId ? { companionId } : {}) })
      .catch(() => {});
  }

  async relayCancelDelegation(
    delegationId: string,
    owner?: string,
    companionId?: string,
  ): Promise<CompanionDelegation | { delegationId: string; cancelRequested: true; status: "cancelled" }> {
    const { repo, registry, hostId, dataEpoch } = this.#deps;
    const existing = repo.companionDelegation(delegationId);
    if (!existing) {
      if (companionId && !registry.getCompanion(companionId))
        throw new CommandError("not_found", "Unknown relay target");
      const key = this.cancelKey(delegationId, companionId, owner);
      repo.write(() => {
        if (!repo.setKv || !repo.getKv) throw new CommandError("invalid_state", "Durable cancellation unavailable");
        repo.setKv(key, true, this.#now());
      });
      await this.discardCancelledUpload(delegationId, owner, companionId);
      return { delegationId, cancelRequested: true, status: "cancelled" };
    }
    if (
      existing.fromCompanion.hostId === hostId ||
      existing.toCompanion.hostId !== hostId ||
      existing.toCompanion.dataEpoch !== dataEpoch ||
      (companionId && existing.toCompanion.companionId !== companionId)
    )
      throw new CommandError("forbidden", "Relay cancellation target mismatch");
    this.checkRelayOwner(delegationId, owner);
    return await this.cancel({
      type: "companion.delegate.cancel",
      commandId: `relay-cancel-${this.#now()}`,
      companionId: existing.toCompanion.companionId,
      delegationId,
    });
  }

  getRelayDelegation(delegationId: string): CompanionDelegation {
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${delegationId}`);
    return existing;
  }

  private verifyStagedAttachment(root: string, expected: CompanionDelegationAttachment) {
    const path = join(root, "attachments", expected.name);
    const info = lstatSync(path);
    if (
      !info.isFile() ||
      info.size !== expected.sizeBytes ||
      sha256Hex(readFileSync(assertContainedRealPath(root, path))) !== expected.sha256
    )
      throw new CommandError("integrity_error", "Stored attachment differs from its manifest");
  }

  private installRelayAttachment(root: string, name: string, bytes: Buffer) {
    const folder = join(root, "attachments");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(assertContainedRealPath(root, folder), name), bytes, { flag: "wx", mode: 0o600 });
  }

  async relayUploadAttachment(delegationId: string, body: RelayAttachmentInput): Promise<{ ok: true }> {
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing) throw new CommandError("not_found", `Delegation not found: ${delegationId}`);
    if (existing.toCompanion.hostId !== this.#deps.hostId) {
      throw new CommandError("forbidden", "Delegation target is not on this Host");
    }
    if (
      !this.#deps.getDefaults().allowCrossHostDelegation ||
      existing.transportMode === "local" ||
      existing.cancelRequested ||
      ["cancelled", "completed", "failed"].includes(existing.status)
    )
      throw new CommandError("invalid_state", "Delegation is not accepting attachments");
    const expected = existing.attachments.find((entry) => sameFile(entry, body));
    if (!expected || !relayLeaf(body.name))
      throw new CommandError("integrity_error", "Attachment not in delegation manifest");
    const bytes = verifiedInline(body);
    const root = companionDelegationDir(this.#deps.dataDir, existing.toCompanion.companionId, delegationId);
    if (existsSync(join(root, "attachments", body.name))) this.verifyStagedAttachment(root, expected);
    else this.installRelayAttachment(root, body.name, bytes);
    return { ok: true };
  }

  getOutboundAttachment(
    companionId: string,
    delegationId: string,
    name: string,
  ): { bytes: Buffer; mime: string; sha256: string } {
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing || existing.fromCompanion.companionId !== companionId) {
      throw new CommandError("not_found", `Delegation attachment not found: ${delegationId}/${name}`);
    }
    const safeName = sanitizeLeafName(name);
    const meta = existing.attachments.find((a) => sanitizeLeafName(a.name) === safeName);
    if (!meta) throw new CommandError("not_found", `Attachment '${safeName}' not listed on delegation`);
    const delivDir = companionDelegationDir(this.#deps.dataDir, companionId, delegationId);
    const realPath = assertContainedRealPath(delivDir, join(delivDir, "attachments", safeName));
    const bytes = readFileSync(realPath);
    if (sha256Hex(bytes) !== meta.sha256) {
      throw new CommandError("integrity_error", `Attachment '${safeName}' sha256 mismatch`);
    }
    return { bytes, mime: meta.mime, sha256: meta.sha256 };
  }

  getRelayArtifact(delegationId: string, name: string): { bytes: Buffer; mime: string; sha256: string } {
    const existing = this.#deps.repo.companionDelegation(delegationId);
    if (!existing || existing.toCompanion.hostId !== this.#deps.hostId) {
      throw new CommandError("not_found", `Relay delegation artifact not found: ${delegationId}/${name}`);
    }
    const safeName = sanitizeLeafName(name);
    const art = existing.resultArtifacts.find((a) => sanitizeLeafName(a.name) === safeName);
    if (!art) throw new CommandError("not_found", `Artifact '${safeName}' not found on delegation`);
    const delivDir = companionDelegationDir(this.#deps.dataDir, existing.toCompanion.companionId, delegationId);
    const realPath = storedArtifactPath(this.#deps.dataDir, delivDir, art);
    const bytes = readFileSync(realPath);
    if (sha256Hex(bytes) !== art.sha256) {
      throw new CommandError("integrity_error", `Artifact '${safeName}' sha256 mismatch`);
    }
    return { bytes, mime: art.mime, sha256: art.sha256 };
  }

  cleanupCompanionDelegations(companionId: string): void {
    const wakeTimer = this.#wakeTimers.get(companionId);
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      this.#wakeTimers.delete(companionId);
    }
    const delegations = this.#deps.repo.companionDelegations(companionId);
    for (const d of delegations) {
      this.stopDelivery(d.delegationId);
      if (d.toCompanion.companionId === companionId && d.toCompanion.hostId === this.#deps.hostId) {
        void this.#deps.dispatcher.cancelDelegateTurns(d.delegationId);
      } else if (
        d.fromCompanion.companionId === companionId &&
        d.fromCompanion.hostId === this.#deps.hostId &&
        d.toCompanion.hostId !== this.#deps.hostId &&
        d.transportMode === "peer_direct" &&
        (d.status === "pending_delivery" || d.status === "running" || d.status === "needs_input")
      ) {
        const peers = this.getPeers();
        if (peers) {
          void peers.cancelPeerDelegation(d.toCompanion.hostId, d.delegationId).catch(() => {});
        }
      }
    }
  }

  close(): void {
    this.#closed = true;
    this.#uploads.close();
    this.#catalogs?.close();
    for (const entry of this.#inFlight.values()) entry.controller.abort();
    this.#inFlight.clear();
    this.#resultLookups.clear();
    this.#retryAttempts.clear();
    for (const t of this.#wakeTimers.values()) clearTimeout(t);
    this.#wakeTimers.clear();
    for (const t of this.#retryTimers.values()) clearTimeout(t);
    this.#retryTimers.clear();
  }
}
