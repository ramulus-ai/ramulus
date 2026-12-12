// Agent access, Pet turn capabilities, Host capacity and Peer Host summaries.
import { z } from "zod";
import { RuntimeSessionOwnerKind } from "./browser.ts";
import { ComputerScope } from "./computer.ts";
import {
  AgentScopeFence,
  DeviceAccessScope,
  DeviceCapability,
  ExecutorId,
  Id,
  PermissionMode,
  RouteKind,
} from "./model.ts";

export { ComputerScope };

/** Derived Agent access and delegation depth. */
export const AgentAccessSummary = z.object({
  readOnly: z.boolean(),
  depth: z.number().int().min(0),
  allowedPeerHostIds: z.array(Id),
  scopeFence: AgentScopeFence.nullable().optional(),
});
export type AgentAccessSummary = z.infer<typeof AgentAccessSummary>;

export const COMPUTER_CAPACITY_TAGS = [
  "computer:ready",
  "display:virtual",
  "encoder:videotoolbox",
  "encoder:mf",
  "encoder:vaapi",
] as const;
export type ComputerCapacityTag = (typeof COMPUTER_CAPACITY_TAGS)[number];

export const HostCapacitySnapshot = z.object({
  hostId: Id,
  observedAt: z.number().int(),
  slots: z.object({
    hostUsed: z.number().int().nonnegative(),
    hostLimit: z.number().int().positive().nullable(),
    queueUsed: z.number().int().nonnegative(),
    queueLimit: z.number().int().positive().nullable(),
  }),
  executors: z.array(
    z.object({
      id: ExecutorId,
      status: z.enum(["ready", "partial", "needs-login", "not-installed", "probing", "unsupported", "error"]),
      used: z.number().int().nonnegative(),
      limit: z.number().int().positive().nullable(),
      modelsCount: z.number().int().nonnegative(),
    }),
  ),
  platform: z.object({
    os: z.string(),
    arch: z.string(),
    /** Canonical computer tags: `computer:ready`, `display:virtual`, `encoder:videotoolbox`, `encoder:mf`, `encoder:vaapi`. */
    tags: z.array(z.string()),
  }),
});
export type HostCapacitySnapshot = z.infer<typeof HostCapacitySnapshot>;

export const PeerHostSummary = z.object({
  alias: z.string(),
  hostId: Id,
  dataEpoch: Id,
  name: z.string(),
  enabled: z.boolean(),
  paired: z.boolean().optional(),
  delegationWorkspaceIds: z.array(Id).optional(),
  connection: z.enum(["live", "connecting", "reconnecting", "unauthorized", "disabled"]),
  activeRoute: RouteKind.nullable(),
  paths: z.array(RouteKind),
  capabilities: z.array(DeviceCapability),
  scope: DeviceAccessScope,
  allowedWorkspaceIds: z.array(Id),
  expiresAt: z.number().int(),
  capacity: HostCapacitySnapshot.nullable(),
  error: z.string().nullable(),
});
export type PeerHostSummary = z.infer<typeof PeerHostSummary>;

export const PetTurnRole = z.enum(["main", "worker", "delegate"]);
export type PetTurnRole = z.infer<typeof PetTurnRole>;

export const PetGrantCap = z.enum(["readonly_triage", "standard"]);
export type PetGrantCap = z.infer<typeof PetGrantCap>;

export const PetWorkspaceAccess = z.enum(["read-only", "workspace"]);
export type PetWorkspaceAccess = z.infer<typeof PetWorkspaceAccess>;

export const PetDefaultWorkspacePolicy = z.enum(["all_workspaces", "readonly_all", "deny_all"]);
export type PetDefaultWorkspacePolicy = z.infer<typeof PetDefaultWorkspacePolicy>;

export const PetTokenWorkspaceGrant = z.object({
  scopeKind: z.enum(["project", "workspace"]),
  scopeId: Id,
  access: PetWorkspaceAccess,
});
export type PetTokenWorkspaceGrant = z.infer<typeof PetTokenWorkspaceGrant>;

export const PetTokenPrincipal = z.object({
  actorKind: z.literal("pet_turn"),
  petId: Id,
  turnId: Id,
  role: PetTurnRole,
  workerId: Id.nullable().optional(),
  delegationId: Id.nullable().optional(),
  grantCap: PetGrantCap.nullable().optional(),
  untrustedSource: z.boolean().optional(),
  readOnly: z.boolean().default(false),
  allowCrossHostDelegation: z.boolean().default(true),
  workspaceGrants: z.array(PetTokenWorkspaceGrant).default([]),
  computerScope: ComputerScope.nullable().optional(),
});
export type PetTokenPrincipal = z.infer<typeof PetTokenPrincipal>;

export const ActorContext = z.object({
  actor: z.object({
    kind: z.enum(["local-operator", "browser", "device", "agent", "pet_turn"]),
    authorityId: z.string(),
    agentId: Id.nullable(),
    deviceGrantId: Id.nullable(),
    petId: Id.nullable().optional(),
    turnId: Id.nullable().optional(),
    petRole: PetTurnRole.nullable().optional(),
    executor: ExecutorId.nullable().optional(),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    fast: z.boolean().nullable().optional(),
    permissionMode: PermissionMode.nullable().optional(),
    profile: z.string().nullable().optional(),
    suite: z.string().nullable().optional(),
  }),
  host: z.object({
    id: Id,
    dataEpoch: Id,
    instanceId: Id,
    name: z.string(),
    version: z.string(),
    kind: z.enum(["local", "remote"]),
  }),
  scope: z.object({
    projectId: Id.nullable(),
    workspaceId: Id.nullable(),
    repoKey: z.string().nullable(),
    readOnly: z.boolean().optional(),
    allowedWorkspaceIds: z.array(Id).nullable(),
    allowedProjectIds: z.array(Id).nullable().optional(),
    allowedPeerHostIds: z.array(Id).nullable(),
    capabilities: z.array(z.string()),
    depth: z.number().int().nullable(),
    scopeFence: AgentScopeFence.nullable().optional(),
    computerScope: ComputerScope.nullable().optional(),
    specSourceId: Id.nullable().optional(),
    specChangeId: Id.nullable().optional(),
  }),
  runtimeSurfaces: z
    .object({
      terminals: z.array(
        z.object({
          id: Id,
          workspaceId: Id,
          name: z.string().nullable(),
          title: z.string(),
          running: z.boolean(),
          exitCode: z.number().int().nullable(),
          ownerKind: RuntimeSessionOwnerKind,
          agentId: Id.nullable(),
          cwd: z.string().nullable(),
          lastActivityAt: z.number().int().nullable(),
        }),
      ),
      browsers: z.array(
        z.object({
          id: Id,
          workspaceId: Id.nullable(),
          name: z.string().nullable(),
          url: z.string(),
          title: z.string(),
          state: z.string(),
          ownerKind: RuntimeSessionOwnerKind,
          agentId: Id.nullable(),
          profileId: z.string(),
          consoleErrorCount: z.number().int().nonnegative(),
          networkErrorCount: z.number().int().nonnegative(),
          handoffStatus: z.string().nullable(),
        }),
      ),
      computers: z.array(
        z.object({
          id: Id,
          workspaceId: Id.nullable(),
          name: z.string().nullable(),
          targetId: z.string(),
          targetLabel: z.string(),
          targetKind: z.string(),
          state: z.string(),
          ownerKind: RuntimeSessionOwnerKind,
          agentId: Id.nullable(),
          handoffStatus: z.string().nullable(),
        }),
      ),
    })
    .optional(),
  workspaceSummary: z
    .object({
      name: z.string(),
      path: z.string(),
      branch: z.string().nullable(),
      isGit: z.boolean(),
      isPrimary: z.boolean(),
      isWorktree: z.boolean(),
      worktreeDepth: z.number().int().nonnegative(),
      originWorkspaceId: Id.nullable(),
      baseRef: z.string().nullable(),
      projectName: z.string().nullable(),
      siblingWorktreeCount: z.number().int().nonnegative(),
      projectWorkspaceCount: z.number().int().nonnegative(),
      peersCount: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  peers: z.array(PeerHostSummary),
});
export type ActorContext = z.infer<typeof ActorContext>;

export const PeerHostRoutes = {
  list: "/api/host/peers",
  inspect: "/api/host/peers/inspect",
  peer: (id: string) => `/api/host/peers/${encodeURIComponent(id)}`,
  enable: (id: string) => `/api/host/peers/${encodeURIComponent(id)}/enable`,
  test: (id: string) => `/api/host/peers/${encodeURIComponent(id)}/test`,
} as const;

/** True when a Pet turn principal is strictly clamped to read-only triage (untrusted trigger, cap, or read-only mode). */
export function isPetPrincipalReadOnly(
  principal: Pick<PetTokenPrincipal, "readOnly" | "untrustedSource" | "grantCap">,
): boolean {
  return Boolean(principal.readOnly || principal.untrustedSource || principal.grantCap === "readonly_triage");
}

const ACCESS_RANK: Record<PetWorkspaceAccess, number> = {
  "read-only": 0,
  workspace: 1,
};

/** Evaluates effective per-Workspace access for a Pet from its PetWorkspaceGrant list and Host default policy. */
export function resolvePetWorkspaceAccess(
  grants: readonly Pick<PetTokenWorkspaceGrant, "scopeKind" | "scopeId" | "access">[],
  target: { workspaceId: string; projectId?: string | null },
  defaultPolicy: PetDefaultWorkspacePolicy = "readonly_all",
): PetWorkspaceAccess | "none" {
  let best: PetWorkspaceAccess | null = null;
  for (const g of grants) {
    const matches =
      (g.scopeKind === "workspace" && g.scopeId === target.workspaceId) ||
      (g.scopeKind === "project" && target.projectId != null && g.scopeId === target.projectId);
    if (!matches) continue;
    if (!best || ACCESS_RANK[g.access] > ACCESS_RANK[best]) {
      best = g.access;
    }
  }
  if (best) return best;
  if (defaultPolicy === "all_workspaces") return "workspace";
  return defaultPolicy === "readonly_all" ? "read-only" : "none";
}
