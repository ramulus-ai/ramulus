// Pure view-model helpers for Companion's right-sidebar Workspaces / Projects territory tab:
// keeps the workspace access resolver available for compatibility tests while the browsing view uses the
// Companion's full Host workspace context and presents one Workbench-style project hierarchy.

import type {
  Agent,
  CompanionDefaultWorkspacePolicy,
  CompanionWorkerSession,
  CompanionWorkspaceAccess,
  CompanionWorkspaceGrant,
  HostCompanionDefaults,
  Project,
  Workspace,
  WorkspaceChanges,
} from "@ramulus/core";
import { splitHostScope, unscopeIdentifier } from "@ramulus/core";
import { type AgentIndex, indexAgents, orderWorkspacesAsFamilies, sortProjects, workspacesOf } from "../model/tree.ts";
import { sidebarAgentWorktrees } from "../workbench/model/agent-ownership.ts";

export type EffectiveCompanionWorkspaceAccess = CompanionWorkspaceAccess | "none";

export interface ResolvedCompanionWorkspaceAccess {
  effective: EffectiveCompanionWorkspaceAccess;
  /** Explicit workspace-level override when set (null means inheriting project grant or Host default). */
  workspaceGrant: CompanionWorkspaceAccess | null;
  /** Explicit project-level override when set. */
  projectGrant: CompanionWorkspaceAccess | null;
  source: "workspace_grant" | "project_grant" | "default";
}

export interface CompanionWorkspaceEntry {
  ws: Workspace;
  project: Project;
  isFamilyChild: boolean;
  depth: number;
  parentWsId: string | null;
  parentBranch: string | null;
  access: ResolvedCompanionWorkspaceAccess;
  agentCount: number;
  workers: readonly CompanionWorkerSession[];
  changedFilesCount: number;
}

export interface CompanionProjectBucket {
  project: Project;
  workspaces: CompanionWorkspaceEntry[];
}

export interface CompanionAccessGroup {
  tier: EffectiveCompanionWorkspaceAccess;
  projects: CompanionProjectBucket[];
  workspaceCount: number;
}

export interface CompanionWorkspacesModel {
  defaultPolicy: CompanionDefaultWorkspacePolicy;
  totalWorkspaces: number;
  authorizedCount: number;
  groups: CompanionAccessGroup[];
  agentIndex: AgentIndex;
}

function defaultPolicyAccess(policy: CompanionDefaultWorkspacePolicy): EffectiveCompanionWorkspaceAccess {
  switch (policy) {
    case "all_workspaces":
      return "workspace";
    case "readonly_all":
      return "read-only";
    case "deny_all":
      return "none";
  }
}

/** Resolves a Companion's effective access to a single Workspace following Host precedence. */
export function resolveCompanionWorkspaceAccess(
  ws: Pick<Workspace, "id" | "projectId">,
  grants: readonly CompanionWorkspaceGrant[] | null | undefined,
  defaultPolicy: CompanionDefaultWorkspacePolicy = "all_workspaces",
): ResolvedCompanionWorkspaceAccess {
  let workspaceGrant: CompanionWorkspaceAccess | null = null;
  let projectGrant: CompanionWorkspaceAccess | null = null;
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

/** HostDirectory scopes workspace and Companion IDs, but nested Worker refs
 * are Host-local. Never resolve them by path, branch, or another source. */
export function companionProjectWorkspaces(workspaces: readonly Workspace[], hostId: string, companionId?: string) {
  const source = companionId ? splitHostScope(companionId).sourceKey : null;
  return workspaces.filter(
    (w) =>
      !w.archived &&
      w.role !== "companion" &&
      (!w.hostId || w.hostId === hostId) &&
      (!companionId || splitHostScope(w.id).sourceKey === source),
  );
}

/**
 * Builds the Companion Workspaces model scoped to the Companion's owning Host.
 * It preserves the access-aware shape for older callers while the Companion sidebar
 * passes no per-workspace grants and therefore renders one full-access hierarchy.
 */
export function buildCompanionWorkspacesModel(input: {
  companionHostId: string;
  companionId?: string;
  workers?: readonly CompanionWorkerSession[];
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  agents: readonly Agent[];
  changesByWorkspace?: Readonly<Record<string, { data?: WorkspaceChanges | null } | undefined>>;
  grants?: readonly CompanionWorkspaceGrant[] | null;
  hostDefaults?: Pick<HostCompanionDefaults, "defaultWorkspacePolicy"> | null;
  projectOrder?: readonly string[];
  workspaceOrder?: Readonly<Record<string, readonly string[]>>;
}): CompanionWorkspacesModel {
  const defaultPolicy: CompanionDefaultWorkspacePolicy = input.hostDefaults?.defaultWorkspacePolicy ?? "all_workspaces";

  const hostWorkspaces = companionProjectWorkspaces(input.workspaces, input.companionHostId, input.companionId);
  const workersByWorkspace = new Map<string, CompanionWorkerSession[]>();
  for (const worker of input.workers ?? []) {
    if (
      worker.companionId !== input.companionId ||
      !worker.workspaceRef ||
      worker.status === "archived" ||
      worker.status === "stopped"
    )
      continue;
    const id = worker.workspaceRef.workspaceId;
    const list = workersByWorkspace.get(id) ?? [];
    list.push(worker);
    workersByWorkspace.set(id, list);
  }
  const hostWsIds = new Set(hostWorkspaces.map((w) => w.id));
  const hostProjectIds = new Set(hostWorkspaces.map((w) => w.projectId));

  const orderedProjects = sortProjects(
    input.projects.filter((p) => hostProjectIds.has(p.id)),
    input.projectOrder,
  );

  // A top-level Agent keeps its original checkout as `workspaceId`. When it
  // creates or owns a Worktree, the Workbench presents the conversation tree
  // under that Worktree through this display projection. Companion must use
  // the same projection so counts follow the visible row.
  const displayWorktrees = sidebarAgentWorktrees(input.agents, hostWorkspaces);
  const visibleAgents = input.agents.filter((a) => !a.archived && hostWsIds.has(a.workspaceId));
  const agentIndex = indexAgents(visibleAgents, "attention", undefined, undefined, undefined, displayWorktrees);

  const tierBuckets: Record<EffectiveCompanionWorkspaceAccess, CompanionProjectBucket[]> = {
    workspace: [],
    "read-only": [],
    none: [],
  };

  let totalWorkspaces = 0;
  let authorizedCount = 0;

  for (const project of orderedProjects) {
    const projectWs = workspacesOf(project.id, hostWorkspaces, input.workspaceOrder?.[project.id]);
    const familyEntries = orderWorkspacesAsFamilies(projectWs);
    const byTierInProject: Record<EffectiveCompanionWorkspaceAccess, CompanionWorkspaceEntry[]> = {
      workspace: [],
      "read-only": [],
      none: [],
    };

    for (const fam of familyEntries) {
      const access = resolveCompanionWorkspaceAccess(fam.ws, input.grants, defaultPolicy);
      totalWorkspaces += 1;
      if (access.effective !== "none") authorizedCount += 1;

      const entry: CompanionWorkspaceEntry = {
        ws: fam.ws,
        project,
        isFamilyChild: fam.isFamilyChild,
        depth: fam.depth,
        parentWsId: fam.parentWsId,
        parentBranch: fam.parentBranch,
        access,
        workers: workersByWorkspace.get(unscopeIdentifier(fam.ws.id)) ?? [],
        agentCount: agentIndex.roots.get(fam.ws.id)?.length ?? 0,
        changedFilesCount: uniqueChangedFilesCount(input.changesByWorkspace?.[fam.ws.id]?.data),
      };
      byTierInProject[access.effective].push(entry);
    }

    for (const tier of ["workspace", "read-only", "none"] as const) {
      const list = byTierInProject[tier];
      if (list.length > 0) {
        tierBuckets[tier].push({ project, workspaces: list });
      }
    }
  }

  const groups: CompanionAccessGroup[] = [];
  for (const tier of ["workspace", "read-only", "none"] as const) {
    const projects = tierBuckets[tier];
    if (projects.length === 0) continue;
    const workspaceCount = projects.reduce((n, bucket) => n + bucket.workspaces.length, 0);
    groups.push({ tier, projects, workspaceCount });
  }

  return {
    defaultPolicy,
    totalWorkspaces,
    authorizedCount,
    groups,
    agentIndex,
  };
}
