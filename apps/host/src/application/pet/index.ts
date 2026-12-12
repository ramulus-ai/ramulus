// Pet Host Module composition: Stage 1 services (Defaults, Multi-Pet Registry,
// Workspace Sync, Dual-Plane Publication, Priority Dispatcher) + Stage 2-3 subsystems
// (Three-Tier Memory & Compaction, Cross-Host Delegation, 7-Channel Triggers & Notifications, Marketplace).
import type {
  Command,
  HostPetDefaults,
  PetDelegation,
  PetInstanceConfig,
  PetPendingPermission,
  PetSummary,
  PetTokenPrincipal,
} from "@ramulus/core";
import type { ProfileCatalog } from "@ramulus/profile";
import type { Context } from "hono";
import type { PeerHostManager } from "../../connections/peers.ts";
import type { PushNotificationService } from "../../connections/push.ts";
import type { SecretVault } from "../../security/vault.ts";
import type { AttachmentStore } from "../../storage/attachments.ts";
import type { AgentAccessService } from "../agents/access.ts";
import type { AuthResolver } from "../agents/auth-resolver.ts";
import type { Executors } from "../agents/executors.ts";
import { CommandError } from "../command-error.ts";
import type { McpHealthService } from "../library/mcp-health.ts";
import type { McpMarketService } from "../library/mcp-market.ts";
import type { McpOAuthService } from "../library/mcp-oauth.ts";
import type { McpRouterService } from "../library/mcp-router.ts";
import type { SkillsSourceService } from "../library/skills-source.ts";
import type {
  CommandStore,
  PetCommandContext,
  PetHostModule,
  RelayWebhookPayload,
  RelayWebhookResult,
} from "../ports.ts";
import type { Scheduler } from "../scheduling/scheduler.ts";
import { PetAvatarAssetStore } from "./avatar-store.ts";
import { PetDefaultsService } from "./defaults.ts";
import { PetDelegationService, type RelayAttachmentInput } from "./delegation.ts";
import { PetDispatcher } from "./dispatcher.ts";
import { PetMarketService } from "./market.ts";
import { PetMemoryService } from "./memory.ts";
import { PetPublicationService } from "./publication.ts";
import { PetRegistryService } from "./registry.ts";
import { PetTriggerService } from "./triggers.ts";
import { PetWorkspaceSyncService } from "./workspace-sync.ts";

export * from "./avatar-store.ts";
export * from "./defaults.ts";
export * from "./delegation.ts";
export * from "./dispatcher.ts";
export * from "./http-routes.ts";
export * from "./market.ts";
export * from "./memory.ts";
export * from "./publication.ts";
export * from "./registry.ts";
export * from "./triggers.ts";
export * from "./workspace-sync.ts";

interface PetStage23Hooks {
  handleCommand?: (
    cmd: Command,
    ctx: PetCommandContext,
  ) => Promise<Record<string, string> | null> | Record<string, string> | null;
  handlePublicWebhook?: (payload: RelayWebhookPayload) => Promise<RelayWebhookResult>;
  listPublicHooks?: () => Array<{ publicHookId: string; offlinePolicy: "reject_503" | "relay_buffer" }>;
  onScheduleTriggerFire?: (petId: string, triggerId: string, scheduledAt: number) => Promise<void> | void;
  handleDirectWebhook?: (c: Context) => Promise<Response> | Response;
  handlePublicWebhookHttp?: (c: Context) => Promise<Response> | Response;
  listDelegationTargets?: () => Promise<unknown> | unknown;
  listMarket?: (
    query: { q?: string; category?: string; petId?: string; live?: boolean },
    signal?: AbortSignal,
  ) => Promise<unknown> | unknown;
  preflightMarket?: (body: unknown) => Promise<unknown> | unknown;
  listMemory?: (petId: string, query: { q?: string; tier?: string }) => unknown;
  listCompactions?: (petId: string) => unknown;
  listDelegations?: (petId: string) => unknown;
  getDelegationAttachment?: (
    petId: string,
    delegationId: string,
    name: string,
  ) => { bytes: Buffer; mime: string; sha256: string };
  relayCreateDelegation?: (body: {
    delegation: PetDelegation;
    attachments?: RelayAttachmentInput[];
  }) => Promise<unknown>;
  relayGetDelegation?: (delegationId: string) => unknown;
  relayCancelDelegation?: (delegationId: string) => Promise<unknown>;
  relayReplyDelegation?: (delegationId: string, text: string) => Promise<unknown>;
  relayUploadAttachment?: (delegationId: string, body: RelayAttachmentInput) => Promise<unknown>;
  relayGetArtifact?: (delegationId: string, name: string) => { bytes: Buffer; mime: string; sha256: string };
  listTriggers?: (petId: string) => unknown;
  listTriggerRuns?: (petId: string, opts?: { triggerId?: string; limit?: number }) => unknown;
  previewTrigger?: (petId: string, triggerId: string, body: unknown) => unknown;
  listNotificationDeliveries?: (petId: string, opts?: { limit?: number }) => unknown;
  close?: () => Promise<void> | void;
}

interface PetStage23ServicesInput {
  hostName?: string;
  vault?: SecretVault | null;
  scheduler?: Scheduler | null;
  peers?: PeerHostManager | null;
  push?: PushNotificationService | null;
  mcpOAuth?: McpOAuthService | null;
  mcpHealth?: McpHealthService | null;
  mcpMarket?: McpMarketService | null;
  mcpRouter?: McpRouterService | null;
  skillsSource?: SkillsSourceService | null;
  fetchImpl?: typeof fetch;
}

export interface PetHostService extends PetHostModule {
  readonly repo: CommandStore;
  readonly attachments: AttachmentStore | undefined;
  readonly avatars: PetAvatarAssetStore;
  readonly defaults: PetDefaultsService;
  readonly sync: PetWorkspaceSyncService;
  readonly registry: PetRegistryService;
  readonly publication: PetPublicationService;
  readonly dispatcher: PetDispatcher;
  readonly memory: PetMemoryService;
  readonly delegation: PetDelegationService;
  readonly triggers: PetTriggerService;
  readonly market: PetMarketService;
  stage23: PetStage23Hooks | null;
  attachStage23(hooks: PetStage23Hooks): void;
  attachStage23Services(services: PetStage23ServicesInput): void;
  startStage3(): void;
  onRemotePetDelegationEvent(peerHostId: string, delegation: PetDelegation): Promise<void>;
  onRemotePetCatalogChanged(peerHostId: string): void;
  onPeerOnline(peerHostId: string): void;
}

function stringifyResult(obj: Record<string, unknown> | null): Record<string, string> | null {
  if (!obj) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === "string" ? v : String(v);
  }
  return out;
}

export function createPetHostModule(options: {
  repo: CommandStore;
  executors: Executors;
  agentAccess: AgentAccessService;
  authResolver: AuthResolver;
  attachments?: AttachmentStore;
  profileCatalog: ProfileCatalog;
  hostId: string;
  hostName?: string;
  dataEpoch: string;
  dataDir: string;
  petsDir: string;
  vault?: SecretVault | null;
  scheduler?: Scheduler | null;
  peers?: PeerHostManager | null;
  push?: PushNotificationService | null;
  mcpOAuth?: McpOAuthService | null;
  mcpHealth?: McpHealthService | null;
  mcpMarket?: McpMarketService | null;
  mcpRouter?: McpRouterService | null;
  skillsSource?: SkillsSourceService | null;
  getLocalHostBaseUrl?: () => string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  privateWakeCoalesceMs?: number;
}): PetHostService {
  const avatars = new PetAvatarAssetStore(options.dataDir);
  const defaults = new PetDefaultsService({
    repo: options.repo,
    hostId: options.hostId,
    ...(options.now ? { now: options.now } : {}),
  });

  const sync = new PetWorkspaceSyncService({
    repo: options.repo,
    dataDir: options.dataDir,
    profileCatalog: options.profileCatalog,
    executors: options.executors,
  });

  const registry = new PetRegistryService({
    repo: options.repo,
    defaults,
    sync,
    hostId: options.hostId,
    dataEpoch: options.dataEpoch,
    dataDir: options.dataDir,
    petsDir: options.petsDir,
    ...(options.now ? { now: options.now } : {}),
  });

  const publication = new PetPublicationService({
    repo: options.repo,
    registry,
    hostId: options.hostId,
    dataDir: options.dataDir,
    ...(options.now ? { now: options.now } : {}),
  });

  const dispatcher = new PetDispatcher({
    repo: options.repo,
    registry,
    sync,
    executors: options.executors,
    agentAccess: options.agentAccess,
    authResolver: options.authResolver,
    ...(options.attachments ? { attachments: options.attachments } : {}),
    profileCatalog: options.profileCatalog,
    hostId: options.hostId,
    dataDir: options.dataDir,
    ...(options.getLocalHostBaseUrl ? { getLocalHostBaseUrl: options.getLocalHostBaseUrl } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.privateWakeCoalesceMs !== undefined ? { privateWakeCoalesceMs: options.privateWakeCoalesceMs } : {}),
  });

  const runtimeServices: PetStage23ServicesInput = {
    ...(options.hostName ? { hostName: options.hostName } : {}),
    ...(options.vault !== undefined ? { vault: options.vault } : {}),
    ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
    ...(options.peers !== undefined ? { peers: options.peers } : {}),
    ...(options.push !== undefined ? { push: options.push } : {}),
    ...(options.mcpOAuth !== undefined ? { mcpOAuth: options.mcpOAuth } : {}),
    ...(options.mcpHealth !== undefined ? { mcpHealth: options.mcpHealth } : {}),
    ...(options.mcpMarket !== undefined ? { mcpMarket: options.mcpMarket } : {}),
    ...(options.mcpRouter !== undefined ? { mcpRouter: options.mcpRouter } : {}),
    ...(options.skillsSource !== undefined ? { skillsSource: options.skillsSource } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  };

  const memory = new PetMemoryService({
    repo: options.repo,
    registry,
    sync,
    dispatcher,
    dataDir: options.dataDir,
    ...(options.now ? { now: options.now } : {}),
  });

  let delegation = new PetDelegationService({
    repo: options.repo,
    hostId: options.hostId,
    hostName: runtimeServices.hostName ?? options.hostId,
    dataEpoch: options.dataEpoch,
    dataDir: options.dataDir,
    petsDir: options.petsDir,
    registry,
    dispatcher,
    getDefaults: () => defaults.get(),
    peers: runtimeServices.peers ?? null,
    ...(options.now ? { now: options.now } : {}),
    ...(options.privateWakeCoalesceMs !== undefined ? { wakeCoalesceMs: options.privateWakeCoalesceMs } : {}),
  });

  let triggers = new PetTriggerService({
    repo: options.repo,
    hostId: options.hostId,
    petsDir: options.petsDir,
    defaults,
    registry,
    dispatcher,
    vault: runtimeServices.vault ?? null,
    scheduler: runtimeServices.scheduler ?? null,
    push: runtimeServices.push ?? null,
    mcpOAuth: runtimeServices.mcpOAuth ?? null,
    mcpRouter: runtimeServices.mcpRouter ?? null,
    ...(runtimeServices.fetchImpl ? { fetchImpl: runtimeServices.fetchImpl } : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  let market = new PetMarketService({
    repo: options.repo,
    petsDir: options.petsDir,
    defaults,
    registry,
    triggers,
    workspaceSync: sync,
    mcpOAuth: runtimeServices.mcpOAuth ?? null,
    mcpHealth: runtimeServices.mcpHealth ?? null,
    mcpMarket: runtimeServices.mcpMarket ?? null,
    skillsSource: runtimeServices.skillsSource ?? null,
    ...(options.now ? { now: options.now } : {}),
  });

  const buildDefaultStage23Hooks = (): PetStage23Hooks => ({
    handleCommand: async (cmd, ctx) => {
      const principal: PetTokenPrincipal | null | undefined = ctx.petPrincipal;
      switch (cmd.type) {
        case "pet.memory.upsert":
          return memory.upsert(cmd);
        case "pet.memory.pin":
          return memory.pin(cmd);
        case "pet.memory.forget":
          return memory.forget(cmd);
        case "pet.memory.compact.run":
          return memory.compactRun(cmd);
        case "pet.memory.compact.apply":
          return memory.compactApply(cmd);
        case "pet.memory.compact.rollback":
          return memory.compactRollback(cmd);
        case "pet.delegate.start": {
          const d = await delegation.start(cmd, principal ?? undefined);
          return {
            delegationId: d.delegationId,
            status: d.status,
            transportMode: d.transportMode,
          };
        }
        case "pet.delegate.cancel": {
          const d = await delegation.cancel(cmd);
          return { delegationId: d.delegationId, status: d.status };
        }
        case "pet.delegate.reply": {
          const d = await delegation.reply(cmd);
          return { delegationId: d.delegationId, status: d.status, version: String(d.version) };
        }
        case "pet.delegate.report": {
          const d = await delegation.report(cmd, principal ?? undefined);
          return { delegationId: d.delegationId, status: d.status, version: String(d.version) };
        }
        case "pet.delegate.relayAccept": {
          const d = await delegation.relayAccept(cmd);
          return { delegationId: d.delegationId, status: d.status, version: String(d.version) };
        }
        case "pet.delegate.relayDeliverResult": {
          const d = await delegation.relayDeliverResult(cmd);
          return { delegationId: d.delegationId, status: d.status, version: String(d.version) };
        }
        case "pet.trigger.upsert": {
          const t = triggers.upsertTrigger(cmd);
          return { triggerId: t.triggerId, slug: t.slug, health: t.health };
        }
        case "pet.trigger.enable": {
          const t = triggers.enableTrigger(cmd);
          return { triggerId: t.triggerId, enabled: String(t.enabled), health: t.health };
        }
        case "pet.trigger.remove": {
          triggers.removeTrigger(cmd);
          return { triggerId: cmd.triggerId, removed: "true" };
        }
        case "pet.trigger.test": {
          const run = await triggers.testTrigger(cmd);
          return {
            runId: run.runId,
            outcome: run.outcome,
            ...(run.turnId ? { turnId: run.turnId } : {}),
          };
        }
        case "pet.webhook.rotatePublicHook": {
          const t = triggers.rotatePublicHook(cmd);
          return stringifyResult({
            triggerId: t.triggerId,
            ...(t.source.type === "webhook" && t.source.relayPublicHookId
              ? { relayPublicHookId: t.source.relayPublicHookId }
              : {}),
          });
        }
        case "pet.notify.webhook.test": {
          const res = await triggers.testNotificationWebhook(cmd);
          return stringifyResult({
            ok: String(res.ok),
            ...(res.statusCode !== null ? { statusCode: String(res.statusCode) } : {}),
            ...(res.detail ? { detail: res.detail } : {}),
          });
        }
        case "pet.market.install": {
          const res = await market.install(cmd);
          return stringifyResult({
            packId: res.packId,
            target: res.target,
            ...(res.installedEntryId ? { installedEntryId: res.installedEntryId } : {}),
            ...(res.petId ? { petId: res.petId } : {}),
            ...(res.triggerId ? { triggerId: res.triggerId } : {}),
            ...(res.oauthRequired ? { oauthRequired: "true" } : {}),
          });
        }
        case "pet.market.exportTemplate": {
          const pack = market.exportTemplate(cmd);
          return { packId: pack.id, slug: pack.slug, category: pack.category };
        }
        default:
          throw new CommandError("unsupported", `Unknown Pet command: ${cmd.type}`);
      }
    },
    handlePublicWebhook: (payload) => triggers.handlePublicWebhookRpc(payload),
    listPublicHooks: () => triggers.listPublicHooks(),
    onScheduleTriggerFire: (petId, triggerId, scheduledAt) =>
      triggers.onScheduleTriggerFire(petId, triggerId, scheduledAt),
    handleDirectWebhook: async (c) => {
      const triggerId = c.req.param("triggerId") ?? "";
      const rawBody = await c.req.text();
      const headers = c.req.header();
      const res = await triggers.handleDirectWebhookHttp(triggerId, headers, rawBody);
      return c.json(res.body, res.status as 200 | 202 | 401 | 403 | 404 | 413);
    },
    handlePublicWebhookHttp: async (c) => {
      const publicHookId = c.req.param("publicHookId") ?? "";
      const rawBody = await c.req.text();
      const headers = c.req.header();
      const res = await triggers.handlePublicWebhookHttp(publicHookId, headers, rawBody);
      return c.json(res.body, res.status as 200 | 202 | 401 | 403 | 404 | 413);
    },
    listDelegationTargets: () => delegation.listTargets(),
    listMarket: (query, signal) => market.listLive(query, signal),
    preflightMarket: (body) => {
      const obj = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      return market.preflight({
        packId: String(obj.packId ?? ""),
        target: obj.target === "host_shared" ? "host_shared" : "pet_scoped",
        petId: typeof obj.petId === "string" ? obj.petId : null,
      });
    },
    listMemory: (petId, query) =>
      memory.list(petId, {
        ...(query.q !== undefined ? { q: query.q } : {}),
        ...(query.tier === "hot" || query.tier === "warm" || query.tier === "archive" ? { tier: query.tier } : {}),
      }),
    listCompactions: (petId) => memory.listCompactions(petId),
    listDelegations: (petId) => delegation.listDelegations(petId),
    getDelegationAttachment: (petId, delegationId, name) => delegation.getOutboundAttachment(petId, delegationId, name),
    relayCreateDelegation: (body) =>
      delegation.relayAccept({
        type: "pet.delegate.relayAccept",
        commandId: `relay-${Date.now()}`,
        delegation: body.delegation,
        ...(body.attachments ? { attachments: body.attachments } : {}),
      }),
    relayGetDelegation: (delegationId) => delegation.getRelayDelegation(delegationId),
    relayCancelDelegation: (delegationId) => delegation.relayCancelDelegation(delegationId),
    relayReplyDelegation: (delegationId, text) => {
      const existing = delegation.getRelayDelegation(delegationId);
      return delegation.reply({
        type: "pet.delegate.reply",
        commandId: `relay-reply-${Date.now()}`,
        petId: existing.toPet.petId,
        delegationId,
        text,
      });
    },
    relayUploadAttachment: (delegationId, body) => delegation.relayUploadAttachment(delegationId, body),
    relayGetArtifact: (delegationId, name) => delegation.getRelayArtifact(delegationId, name),
    listTriggers: (petId) => triggers.listTriggers(petId),
    listTriggerRuns: (petId, opts) => triggers.listTriggerRuns(petId, opts),
    previewTrigger: (petId, triggerId, body) => triggers.previewTrigger(petId, triggerId, body),
    listNotificationDeliveries: (petId, opts) => triggers.listNotificationDeliveries(petId, opts),
    close: async () => {
      triggers.close();
      delegation.close();
    },
  });

  registry.attachLifecycleCallbacks({
    onPetSessionInvalidate: (petId, reason) => dispatcher.invalidatePetSession(petId, reason),
    onPetTeardown: (petId) => {
      dispatcher.teardownPet(petId);
      triggers.cleanupPetTriggers(petId);
      delegation.cleanupPetDelegations(petId);
    },
  });

  publication.attachCallbacks({
    onWorkerReported: (worker) => {
      dispatcher.schedulePrivateWake(
        worker.petId,
        `Worker "${worker.title}" (${worker.workerId}) reported (${worker.status}): ${worker.reportSummary ?? ""}`,
      );
    },
    onChoiceAnswered: (petId, label, matterId) => {
      const pet = registry.getPet(petId);
      if (!pet || pet.status !== "active") return;
      dispatcher.sendUserMessage({
        type: "pet.send",
        commandId: `choice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        petId,
        text: label,
        matterId,
        mode: "queue",
      });
    },
    onMessagePublished: (msg) => triggers.handleMessagePublished(msg),
  });

  dispatcher.attachDelegateCallback((delegationId, status, error) => {
    delegation.onDelegateTurnFinished(delegationId, status, error);
  });

  const service: PetHostService = {
    repo: options.repo,
    attachments: options.attachments,
    avatars,
    defaults,
    sync,
    registry,
    publication,
    dispatcher,
    get memory() {
      return memory;
    },
    get delegation() {
      return delegation;
    },
    get triggers() {
      return triggers;
    },
    get market() {
      return market;
    },
    stage23: buildDefaultStage23Hooks(),
    attachStage23(hooks) {
      service.stage23 = hooks;
    },
    attachStage23Services(services) {
      Object.assign(runtimeServices, services);
      triggers.close();
      delegation.close();

      delegation = new PetDelegationService({
        repo: options.repo,
        hostId: options.hostId,
        hostName: runtimeServices.hostName ?? options.hostId,
        dataEpoch: options.dataEpoch,
        dataDir: options.dataDir,
        petsDir: options.petsDir,
        registry,
        dispatcher,
        getDefaults: () => defaults.get(),
        peers: runtimeServices.peers ?? null,
        ...(options.now ? { now: options.now } : {}),
        ...(options.privateWakeCoalesceMs !== undefined ? { wakeCoalesceMs: options.privateWakeCoalesceMs } : {}),
      });

      triggers = new PetTriggerService({
        repo: options.repo,
        hostId: options.hostId,
        petsDir: options.petsDir,
        defaults,
        registry,
        dispatcher,
        vault: runtimeServices.vault ?? null,
        scheduler: runtimeServices.scheduler ?? null,
        push: runtimeServices.push ?? null,
        mcpOAuth: runtimeServices.mcpOAuth ?? null,
        mcpRouter: runtimeServices.mcpRouter ?? null,
        ...(runtimeServices.fetchImpl ? { fetchImpl: runtimeServices.fetchImpl } : {}),
        ...(options.now ? { now: options.now } : {}),
      });

      dispatcher.attachDelegateCallback((delegationId, status, error) => {
        delegation.onDelegateTurnFinished(delegationId, status, error);
      });

      market = new PetMarketService({
        repo: options.repo,
        petsDir: options.petsDir,
        defaults,
        registry,
        triggers,
        workspaceSync: sync,
        mcpOAuth: runtimeServices.mcpOAuth ?? null,
        mcpHealth: runtimeServices.mcpHealth ?? null,
        mcpMarket: runtimeServices.mcpMarket ?? null,
        skillsSource: runtimeServices.skillsSource ?? null,
        ...(options.now ? { now: options.now } : {}),
      });

      service.stage23 = buildDefaultStage23Hooks();
    },
    startStage3() {
      triggers.start();
      delegation.resyncPendingDeliveries();
    },
    async onRemotePetDelegationEvent(peerHostId, remoteDelegation) {
      await delegation.onPeerDelegationUpdate(peerHostId, remoteDelegation);
    },
    onRemotePetCatalogChanged(peerHostId) {
      delegation.refreshRemoteCatalog(peerHostId);
    },
    onPeerOnline(peerHostId) {
      delegation.refreshRemoteCatalog(peerHostId);
      delegation.resyncPendingDeliveries(peerHostId);
    },
    bootstrapPrimaryPet(): PetInstanceConfig | null {
      return registry.bootstrapPrimaryPet();
    },
    recover(): void {
      dispatcher.recover();
    },
    snapshotData(): {
      petDefaults: HostPetDefaults;
      pets: PetSummary[];
      primaryPetId: string | null;
      petPermissions: PetPendingPermission[];
    } {
      const pets = registry.listSummaries();
      const primary =
        pets.find((p) => p.isPrimary && p.status !== "archived") ?? pets.find((p) => p.status !== "archived") ?? null;
      return {
        petDefaults: defaults.get(),
        pets,
        primaryPetId: primary?.petId ?? null,
        petPermissions: dispatcher.listPendingPermissions(),
      };
    },
    getDefaults(): HostPetDefaults {
      return defaults.get();
    },
    listPets(): PetSummary[] {
      return registry.listSummaries();
    },
    getPet(petId: string): PetInstanceConfig | null {
      return registry.getPet(petId);
    },
    async handleCommand(cmd: Command, ctx: PetCommandContext): Promise<Record<string, string> | null> {
      const principal: PetTokenPrincipal | null | undefined = ctx.petPrincipal;
      switch (cmd.type) {
        case "pet.defaults.update": {
          const updated = defaults.update(cmd.patch);
          return { hostId: updated.hostId, updatedAt: String(updated.updatedAt) };
        }
        case "pet.create":
          return registry.createPet(cmd);
        case "pet.configure":
          return stringifyResult(registry.configurePet(cmd));
        case "pet.setPrimary":
          return registry.setPrimaryPet(cmd.petId);
        case "pet.markRead":
          return stringifyResult(registry.markRead(cmd.petId, cmd.lastReadSeq));
        case "pet.session.reset":
          return stringifyResult(registry.resetSession(cmd.petId, cmd.reason));
        case "pet.pause":
          return registry.pausePet(cmd.petId);
        case "pet.resume": {
          const res = registry.resumePet(cmd.petId);
          if (res.status === "active") {
            delegation.flushBatchedPrivateWake(cmd.petId);
          }
          return res;
        }
        case "pet.archive":
          return stringifyResult(registry.archivePet(cmd.petId, cmd.archived));
        case "pet.delete": {
          const res = registry.deletePet(cmd.petId, cmd.deleteFiles, ctx.authorityId);
          return {
            deletedPetId: res.deletedPetId,
            deletedFiles: String(res.deletedFiles),
            ...(res.nextPrimaryPetId ? { nextPrimaryPetId: res.nextPrimaryPetId } : {}),
          };
        }
        case "pet.bindDirectory":
          return stringifyResult(registry.bindDirectory(cmd));
        case "pet.unbindDirectory":
          return stringifyResult(registry.unbindDirectory(cmd.petId));
        case "pet.grant.workspace":
          return registry.grantWorkspace(cmd, ctx.authorityId ?? "local-operator");
        case "pet.notify.rule.update": {
          const rule = triggers.updateNotificationRule(cmd);
          return { ruleId: rule.ruleId };
        }
        case "pet.send": {
          const sent = dispatcher.sendUserMessage(cmd);
          return { messageId: sent.messageId, turnId: sent.turnId, queued: String(sent.queued) };
        }
        case "pet.turn.cancel":
          return await dispatcher.cancelTurn(cmd);
        case "pet.turn.retry":
          return dispatcher.retryTurn(cmd);
        case "pet.turn.check":
          return dispatcher.checkTurn(cmd);
        case "pet.permission.answer": {
          if (principal) {
            throw new CommandError("forbidden", "Pet tokens cannot approve native permission requests");
          }
          return await dispatcher.answerPermission(cmd);
        }
        case "pet.turn.silence":
          return publication.silenceTurn(cmd, principal);
        case "pet.publish":
          return publication.publish(cmd, principal);
        case "pet.choice.answer":
          return publication.answerChoice(cmd);
        case "pet.worker.start": {
          const worker = dispatcher.startWorker(cmd);
          return { workerId: worker.workerId, taskId: worker.taskId, scratchRelDir: worker.scratchRelDir };
        }
        case "pet.worker.send":
          return dispatcher.sendWorkerMessage(cmd);
        case "pet.worker.stop": {
          const w = await dispatcher.stopWorker(cmd);
          return { workerId: w.workerId, status: w.status };
        }
        case "pet.worker.archive": {
          const w = await dispatcher.archiveWorker(cmd);
          return { workerId: w.workerId, status: w.status };
        }
        case "pet.worker.report": {
          const w = publication.reportWorker(cmd, principal);
          return { workerId: w.workerId, status: w.status };
        }
        case "pet.matter.create": {
          const m = publication.createMatter(cmd);
          return { matterId: m.matterId, slug: m.slug, fileRelPath: m.fileRelPath };
        }
        case "pet.matter.update": {
          const m = publication.updateMatter(cmd);
          return { matterId: m.matterId, status: m.status };
        }
        case "pet.matter.resolve": {
          const m = publication.resolveMatter(cmd);
          return { matterId: m.matterId, status: m.status };
        }
        case "pet.matter.archive": {
          const m = publication.archiveMatter(cmd);
          return { matterId: m.matterId, status: m.status };
        }
        default: {
          if (service.stage23?.handleCommand) {
            return await service.stage23.handleCommand(cmd, ctx);
          }
          throw new CommandError("unsupported", `Pet command "${cmd.type}" requires Stage 2-3 (M2A)`);
        }
      }
    },
    async handlePublicWebhook(payload: RelayWebhookPayload): Promise<RelayWebhookResult> {
      if (service.stage23?.handlePublicWebhook) {
        return service.stage23.handlePublicWebhook(payload);
      }
      return {
        status: 501,
        body: { error: { code: "not_implemented", message: "Relay webhook triggers are enabled in Stage 3 (M2A)" } },
      };
    },
    listPublicHooks() {
      return service.stage23?.listPublicHooks?.() ?? [];
    },
    async onScheduleTriggerFire(petId: string, triggerId: string, scheduledAt: number): Promise<void> {
      if (service.stage23?.onScheduleTriggerFire) {
        await service.stage23.onScheduleTriggerFire(petId, triggerId, scheduledAt);
      }
    },
    async close(): Promise<void> {
      await dispatcher.close();
      await service.stage23?.close?.();
    },
  };

  return service;
}
