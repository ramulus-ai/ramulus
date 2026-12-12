// Pure view-model helpers for Pet's right-sidebar Workspaces / Projects territory tab:
// resolves effective Pet workspace access (explicit workspace grant > project grant > host default),
// groups Projects & Worktree families cleanly by authorization tier, and aggregates live Agent/change signals.
import type {
  Agent,
  HostPetDefaults,
  PetDefaultWorkspacePolicy,
  PetWorkspaceAccess,
  PetWorkspaceGrant,
  Project,
  Workspace,
  WorkspaceChanges,
} from "@ramulus/core";
import {
  agentStatusFilter,
  indexAgents,
  orderWorkspacesAsFamilies,
  sortProjects,
  workspaceSignals,
  workspacesOf,
} from "../model/tree.ts";

export type EffectivePetWorkspaceAccess = PetWorkspaceAccess | "none";

export interface ResolvedPetWorkspaceAccess {
  effective: EffectivePetWorkspaceAccess;
  /** Explicit workspace-level override when set (null means inheriting project grant or Host default). */
  workspaceGrant: PetWorkspaceAccess | null;
  /** Explicit project-level override when set. */
  projectGrant: PetWorkspaceAccess | null;
  source: "workspace_grant" | "project_grant" | "default";
}

export interface PetWorkspaceEntry {
  ws: Workspace;
  project: Project;
  isFamilyChild: boolean;
  depth: number;
  parentBranch: string | null;
  access: ResolvedPetWorkspaceAccess;
  agentCount: number;
  runningCount: number;
  attentionCount: number;
  changedFilesCount: number;
}

export interface PetProjectBucket {
  project: Project;
  workspaces: PetWorkspaceEntry[];
}

export interface PetAccessGroup {
  tier: EffectivePetWorkspaceAccess;
  projects: PetProjectBucket[];
  workspaceCount: number;
  attentionCount: number;
  runningCount: number;
}

export interface PetAttentionAgentItem {
  agent: Agent;
  workspace: Workspace;
  project: Project;
  access: ResolvedPetWorkspaceAccess;
}

export interface PetWorkspacesModel {
  defaultPolicy: PetDefaultWorkspacePolicy;
  totalWorkspaces: number;
  authorizedCount: number;
  groups: PetAccessGroup[];
  attentionAgents: PetAttentionAgentItem[];
}

function defaultPolicyAccess(policy: PetDefaultWorkspacePolicy): EffectivePetWorkspaceAccess {
  switch (policy) {
    case "all_workspaces":
      return "workspace";
    case "readonly_all":
      return "read-only";
    case "deny_all":
      return "none";
  }
}

/** Resolves a Pet's effective access to a single Workspace following Host precedence. */
export function resolvePetWorkspaceAccess(
  ws: Pick<Workspace, "id" | "projectId">,
  grants: readonly PetWorkspaceGrant[] | null | undefined,
  defaultPolicy: PetDefaultWorkspacePolicy = "readonly_all",
): ResolvedPetWorkspaceAccess {
  let workspaceGrant: PetWorkspaceAccess | null = null;
  let projectGrant: PetWorkspaceAccess | null = null;
  for (const g of grants ?? []) {
    if (g.scopeKind === "workspace" && g.scopeId === ws.id) {
      workspaceGrant = g.access;
    } else if (g.scopeKind === "project" && g.scopeId === ws.projectId) {
      projectGrant = g.access;
    }
  }
  if (workspaceGrant) {
    return { effective: workspaceGrant, workspaceGrant, projectGrant, source: "workspace_grant" };
  }
  if (projectGrant) {
    return { effective: projectGrant, workspaceGrant: null, projectGrant, source: "project_grant" };
  }
  return {
    effective: defaultPolicyAccess(defaultPolicy),
    workspaceGrant: null,
    projectGrant: null,
    source: "default",
  };
}

function uniqueChangedFilesCount(changes: WorkspaceChanges | null | undefined): number {
  const files = changes?.files;
  if (!files?.length) return 0;
  const paths = new Set<string>();
  for (const f of files) paths.add(f.path);
  return paths.size;
}

function workspaceMatchesQuery(entry: PetWorkspaceEntry, needle: string): boolean {
  if (!needle) return true;
  return (
    entry.ws.name.toLowerCase().includes(needle) ||
    (entry.ws.branch?.toLowerCase().includes(needle) ?? false) ||
    entry.ws.path.toLowerCase().includes(needle) ||
    entry.project.name.toLowerCase().includes(needle)
  );
}

/**
 * Builds the grouped Pet Workspaces model scoped to the Pet's owning Host.
 * Groups workspaces by effective access (`workspace` > `read-only` > `none`),
 * preserving Project and Worktree family hierarchy inside every group.
 */
export function buildPetWorkspacesModel(input: {
  petHostId: string;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  agents: readonly Agent[];
  changesByWorkspace?: Readonly<Record<string, { data?: WorkspaceChanges | null } | undefined>>;
  grants?: readonly PetWorkspaceGrant[] | null;
  hostDefaults?: Pick<HostPetDefaults, "defaultWorkspacePolicy"> | null;
  projectOrder?: readonly string[];
  workspaceOrder?: Readonly<Record<string, readonly string[]>>;
  query?: string;
}): PetWorkspacesModel {
  const defaultPolicy: PetDefaultWorkspacePolicy = input.hostDefaults?.defaultWorkspacePolicy ?? "readonly_all";
  const needle = (input.query ?? "").trim().toLowerCase();

  // Filter to non-archived, non-pet workspaces belonging to this Pet's owning Host.
  const hostWorkspaces = input.workspaces.filter(
    (w) => !w.archived && w.role !== "pet" && (!w.hostId || w.hostId === input.petHostId),
  );
  const hostWsById = new Map(hostWorkspaces.map((w) => [w.id, w]));
  const hostProjectIds = new Set(hostWorkspaces.map((w) => w.projectId));

  const orderedProjects = sortProjects(
    input.projects.filter((p) => hostProjectIds.has(p.id)),
    input.projectOrder,
  );
  const projectById = new Map(orderedProjects.map((p) => [p.id, p]));

  const agentIdx = indexAgents(input.agents);
  const activeAgentCountByWs = new Map<string, number>();
  for (const a of input.agents) {
    if (a.archived || a.parentId || !hostWsById.has(a.workspaceId)) continue;
    activeAgentCountByWs.set(a.workspaceId, (activeAgentCountByWs.get(a.workspaceId) ?? 0) + 1);
  }

  const tierBuckets: Record<EffectivePetWorkspaceAccess, PetProjectBucket[]> = {
    workspace: [],
    "read-only": [],
    none: [],
  };

  let totalWorkspaces = 0;
  let authorizedCount = 0;
  const accessByWsId = new Map<string, ResolvedPetWorkspaceAccess>();

  for (const project of orderedProjects) {
    const projectWs = workspacesOf(project.id, hostWorkspaces, input.workspaceOrder?.[project.id]);
    const familyEntries = orderWorkspacesAsFamilies(projectWs);
    const byTierInProject: Record<EffectivePetWorkspaceAccess, PetWorkspaceEntry[]> = {
      workspace: [],
      "read-only": [],
      none: [],
    };

    for (const fam of familyEntries) {
      const access = resolvePetWorkspaceAccess(fam.ws, input.grants, defaultPolicy);
      accessByWsId.set(fam.ws.id, access);
      totalWorkspaces += 1;
      if (access.effective !== "none") authorizedCount += 1;

      const sig = workspaceSignals(agentIdx, fam.ws.id);
      const entry: PetWorkspaceEntry = {
        ws: fam.ws,
        project,
        isFamilyChild: fam.isFamilyChild,
        depth: fam.depth,
        parentBranch: fam.parentBranch,
        access,
        agentCount: activeAgentCountByWs.get(fam.ws.id) ?? 0,
        runningCount: sig.running,
        attentionCount: sig.attention,
        changedFilesCount: uniqueChangedFilesCount(input.changesByWorkspace?.[fam.ws.id]?.data),
      };
      if (!workspaceMatchesQuery(entry, needle)) continue;
      byTierInProject[access.effective].push(entry);
    }

    for (const tier of ["workspace", "read-only", "none"] as const) {
      const list = byTierInProject[tier];
      if (list.length > 0) {
        tierBuckets[tier].push({ project, workspaces: list });
      }
    }
  }

  const groups: PetAccessGroup[] = [];
  for (const tier of ["workspace", "read-only", "none"] as const) {
    const projects = tierBuckets[tier];
    if (projects.length === 0) continue;
    let workspaceCount = 0;
    let attentionCount = 0;
    let runningCount = 0;
    for (const bucket of projects) {
      for (const entry of bucket.workspaces) {
        workspaceCount += 1;
        attentionCount += entry.attentionCount;
        runningCount += entry.runningCount;
      }
    }
    groups.push({ tier, projects, workspaceCount, attentionCount, runningCount });
  }

  const attentionAgents: PetAttentionAgentItem[] = [];
  for (const agent of input.agents) {
    if (agent.archived) continue;
    if (agentStatusFilter(agent) !== "needs") continue;
    const ws = hostWsById.get(agent.workspaceId);
    if (!ws) continue;
    const project = projectById.get(ws.projectId);
    if (!project) continue;
    const access = accessByWsId.get(ws.id) ?? resolvePetWorkspaceAccess(ws, input.grants, defaultPolicy);
    if (access.effective === "none") continue;
    attentionAgents.push({ agent, workspace: ws, project, access });
  }
  attentionAgents.sort((a, b) => b.agent.updatedAt - a.agent.updatedAt);

  return {
    defaultPolicy,
    totalWorkspaces,
    authorizedCount,
    groups,
    attentionAgents,
  };
}
