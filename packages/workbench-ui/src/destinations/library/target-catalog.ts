import {
  type AgentProfile,
  changeLibraryTarget,
  type ExecutorInfo,
  instructionSetOrder,
  type LibraryEntry,
  type LibraryResource,
  libraryNativeHookEvent,
  libraryProfileExecutor,
  type NativeSyncExecutorStatus,
  type NativeSyncProblem,
  type NativeSyncStatus,
  resolveLibraryTarget,
  sortByExecutorOrder,
} from "@ramulus/core";
import type { T } from "../../i18n.tsx";

export function assignedWorkspaceCount(entry: LibraryEntry) {
  return new Set(entry.targets.filter((t) => t.workspaceId && t.mode !== "disable").map((t) => t.workspaceId)).size;
}

export interface LibraryAgent {
  id: string;
  name: string;
  logo: string;
  launch?: ExecutorInfo | undefined;
  native?: NativeSyncExecutorStatus | undefined;
  profile?: boolean;
  installed: boolean;
}
export function rawLibraryId(id: string) {
  const sep = id.indexOf("~");
  if (sep < 0) return id;
  try {
    return decodeURIComponent(id.slice(sep + 1));
  } catch {
    return id.slice(sep + 1);
  }
}

export function pluginConflictHelp(problem: NativeSyncProblem) {
  if (problem.unavailableRevision) return "plugins.missingRevisionHelp";
  if (problem.skillIssue === "shared_revision") return "plugins.sharedRevisionHelp";
  return problem.code === "io_error" ? "library.protect.writeFailed" : "plugins.nativePreserved";
}

/** Only remove an unambiguous, still-active pin. Inheriting another pin is not "follow latest". */
export function unavailablePluginPin(problem: NativeSyncProblem, entries: readonly LibraryEntry[]) {
  if (!problem.pluginSkill || !problem.unavailableRevision || !problem.entryId || problem.kind !== "skill") return;
  const executor =
    problem.executor === "shared-agents"
      ? problem.workspaceId && problem.affectedExecutors?.length === 1 && problem.affectedExecutors[0]
      : problem.executor;
  if (!executor || (problem.affectedExecutors && !problem.affectedExecutors.includes(executor))) return;
  const entry = entries.find((row) => rawLibraryId(row.id) === problem.entryId);
  if (!entry?.pluginBundle || entry.resource.kind !== "skill" || entry.resource.name !== problem.name) return;
  const pin = entry.targets.find(
    (t) =>
      t.executor === executor && (t.workspaceId ? rawLibraryId(t.workspaceId) : null) === (problem.workspaceId ?? null),
  );
  if (!pin || pin.mode === "disable" || pin.pinnedRevision !== problem.unavailableRevision) return;
  // Drop a workspace override when possible. Otherwise explicitly request latest,
  // since enabling an existing assignment leaves its pin untouched.
  const inherit = pin.workspaceId !== null && resolveLibraryTarget(entry, null, executor).enabled;
  const target = { workspaceId: pin.workspaceId, executor, ...(inherit ? {} : { pinnedRevision: 0 }) };
  const targets = changeLibraryTarget(entry.targets, target, true, inherit);
  const next = resolveLibraryTarget({ ...entry, targets }, target.workspaceId, executor);
  if (next.enabled && !next.pinnedRevision)
    return { entryId: entry.id, revision: entry.revision, target, ...(inherit ? { inherit: true } : {}) };
}

/** Only the Host can advertise destinations. Missing targets stay removable on existing rows. */
export function libraryAgents(
  executors: readonly ExecutorInfo[],
  status?: NativeSyncStatus | null,
  profiles?: readonly AgentProfile[],
) {
  const targets = new Map<string, LibraryAgent>();
  const nativeById = new Map(status?.executors.map((n) => [n.executor, n]));
  const add = (id: string, launch: ExecutorInfo) => {
    if (targets.has(id) || id === "ramulus") return;
    const native = nativeById.get(id);
    const readiness = launch.readiness.status;
    // A stale home directory does not prove the launcher is still installed.
    const installed =
      readiness !== "not-installed" && readiness !== "unsupported" && (readiness !== "probing" || !!native?.installed);
    targets.set(id, { id, name: launch.name || id, logo: id, launch, native, installed });
  };
  for (const exec of executors) if (exec.kind === "external") add(rawLibraryId(exec.id), exec);

  if (status?.supportsAssignment)
    for (const profile of profiles ?? []) {
      const parent = targets.get(profile.executor);
      if (!parent?.launch) continue;
      const id = libraryProfileExecutor(parent.id, profile.id);
      targets.set(id, {
        id,
        name: `${parent.name} · ${profile.name}`,
        logo: parent.id,
        launch: parent.launch,
        profile: true,
        installed: parent.installed,
      });
    }
  return new Map(
    sortByExecutorOrder([...targets.values()])
      .sort((a, b) => Number(b.installed) - Number(a.installed))
      .map((x) => [x.id, x]),
  );
}

export type TargetResource =
  | LibraryResource
  | { kind: "skill" | "instruction" | "profile" }
  | { kind: "mcp"; server: { transport: "http" | "stdio" | "sse" } };
export function targetEligibility(
  agent: LibraryAgent | undefined,
  resource?: TargetResource,
  workspaceId: string | null = null,
  status?: NativeSyncStatus | null,
) {
  if (!agent?.installed || agent.native?.gone) return "set.agents.notInstalled";
  const { native, launch } = agent;
  if (!resource) return;
  if (resource.kind === "suite") return "library.delivery.unsupported";
  const nativeKinds = workspaceId ? (native?.projectKinds ?? native?.supportedKinds) : native?.supportedKinds;
  const nativeSupported = Boolean(nativeKinds?.includes(resource.kind));
  const canWrite =
    native?.enabled &&
    nativeSupported &&
    (native.enabledKinds?.includes(resource.kind) ?? true) &&
    (!workspaceId || status?.projectSync);
  if (resource.kind === "hook" && !libraryNativeHookEvent(agent.logo, resource.event))
    return "library.hook.unsupported";
  if (
    resource.kind === "profile" &&
    (("nativeSubagentEligible" in resource && resource.nativeSubagentEligible === false) ||
      (!canWrite && !launch?.capabilities.nativeSubagents))
  )
    return "library.delivery.unsupported";
  if (resource.kind === "mcp") {
    const transport = resource.server.transport;
    const direct = transport === "stdio" || launch?.capabilities.mcpCapabilities?.[transport] !== false;
    const nativeOk = canWrite && (native?.mcpTransports?.includes(transport) ?? true);
    if (!nativeOk && !direct) return "library.delivery.transport";
  }
  if (launch?.readiness.status === "unsupported" && !canWrite) return "library.delivery.unsupported";
}

/** A shared file can be visible even when this Agent has no explicit target.
 * Keep that separate from the switch. A receipt never proves a running
 * session loaded the file. Only use the old Host fallback for global files. */
export function readsSharedSkill(
  entry: LibraryEntry,
  agent: LibraryAgent | undefined,
  sharedSkillsDir: boolean | undefined,
  workspaceId: string | null = null,
): boolean {
  if (entry.resource.kind !== "skill" || !agent?.installed || !agent.native || agent.native.gone) return false;
  const localId = rawLibraryId(entry.id);
  const localWorkspace = workspaceId ? rawLibraryId(workspaceId) : null;
  const native = agent.native;
  return (
    native.appliedItems?.some((item) => {
      if (item.kind !== "skill" || item.entryId !== localId || item.syncedAt < entry.createdAt) return false;
      if (item.workspaceId !== null) return item.workspaceId === localWorkspace && item.shared === true;
      return native.readsSharedSkills && (item.shared ?? Boolean(sharedSkillsDir));
    }) ?? false
  );
}

export function inheritsParentTarget(
  entry: LibraryEntry,
  agent: LibraryAgent | undefined,
  workspaceId: string | null = null,
): boolean {
  return !!agent?.profile && resolveLibraryTarget(entry, workspaceId, agent.logo).enabled;
}

export function targetDetails(
  t: T,
  agent: LibraryAgent | undefined,
  resource?: TargetResource,
  workspaceId: string | null = null,
  status?: NativeSyncStatus | null,
  entry?: LibraryEntry,
  activeSetId?: string,
  instructionSets: import("@ramulus/core").LibraryInstructionSet[] = [],
) {
  const issue = targetEligibility(agent, resource, workspaceId, status);
  const native = agent?.native;
  const resolved = entry && agent ? resolveLibraryTarget(entry, workspaceId, agent.id) : undefined;
  const enabled = Boolean(resolved?.enabled);
  const hints: string[] = [];
  if (agent?.launch?.readiness.status === "needs-login") hints.push(t("set.agents.needsLogin"));
  if (agent?.launch?.readiness.status === "error") hints.push(t("set.agents.error"));
  if (agent?.launch?.readiness.status === "partial") hints.push(t("library.delivery.partial"));
  if (agent?.profile && !(entry && inheritsParentTarget(entry, agent, workspaceId)))
    hints.push(t("library.delivery.profile"));

  if (resource?.kind === "hook" && native?.hooksDisabled) hints.push(native.hooksDisabled);
  const localId = entry ? rawLibraryId(entry.id) : null;
  const slot = resolved?.source === "global" || !workspaceId ? null : rawLibraryId(workspaceId);
  const instructionSet = entry?.resource.kind === "instruction" ? (entry.resource.setId ?? "default") : undefined;
  const currentSet =
    !instructionSet ||
    activeSetId === undefined ||
    instructionSetOrder({ activeInstructionSetId: activeSetId, instructionSets }, agent?.id).ids.includes(
      instructionSet,
    );
  const projectPath = slot ? status?.projects?.find((p) => p.workspaceId === slot)?.path : undefined;
  const primaryPath = (path: string) =>
    !projectPath || path.replaceAll("\\", "/").startsWith(`${projectPath.replaceAll("\\", "/").replace(/\/$/, "")}/`);
  const instructionFile =
    agent && enabled && currentSet && instructionSet
      ? status?.instructionFiles?.find(
          (f) =>
            f.executor === agent.id &&
            f.workspaceId === slot &&
            f.setId === (activeSetId ?? instructionSet) &&
            primaryPath(f.path),
        )
      : undefined;
  const problem =
    entry &&
    native &&
    agent &&
    status?.problems.find((p) => {
      if (!currentSet || p.nativeAsset || p.kind !== entry.resource.kind) return false;
      const shared = p.executor === "shared-agents" && p.kind === "skill" && native.readsSharedSkills && !p.workspaceId;
      if (shared) return p.entryId === localId || (!p.entryId && p.name === entry.resource.name);
      if ((p.workspaceId ?? null) !== slot) return false;
      if (p.executor !== agent.id && !p.affectedExecutors?.includes(agent.id)) return false;
      if (p.entryId) return p.entryId === localId;
      if (instructionSet && p.instructionIssue) return enabled && primaryPath(p.path);
      if (instructionSet && !slot && native.paths.instruction === p.path) return enabled;
      return p.name === entry.resource.name;
    });
  const receipt =
    entry && currentSet
      ? native?.appliedItems?.find(
          (item) =>
            item.syncedAt >= entry.createdAt &&
            (item.waitingForTurn ||
              item.revision === undefined ||
              item.revision === (resolved?.pinnedRevision || entry.revision)) &&
            item.kind === entry.resource.kind &&
            item.workspaceId === slot &&
            (item.entryId === localId ||
              (!item.entryId &&
                item.entryKey === (instructionSet ? (activeSetId ?? instructionSet) : entry.resource.name))),
        )
      : undefined;
  const written = !!receipt && !receipt.waitingForTurn;
  const issueKey = problem?.instructionIssue;
  const issueText = problem?.unavailableRevision
    ? t("plugins.missingRevisionHelp")
    : problem?.skillIssue === "shared_revision"
      ? t("plugins.sharedRevisionHelp")
      : issueKey
        ? t(
            (
              {
                shared_path: "library.protect.shared",
                modified: "library.protect.modified",
                unreadable: "library.protect.unreadable",
                backup_failed: "library.protect.backupFailed",
                write_failed: "library.protect.writeFailed",
              } as const
            )[issueKey],
          )
        : problem?.kind === "skill" &&
            entry?.pluginBundle &&
            (problem.code === "user_modified" || problem.code === "user_owned_clash")
          ? t("plugins.conflict")
          : problem?.message;
  if (enabled && currentSet && !issue && !problem) {
    if (receipt?.waitingForTurn) hints.push(t("library.delivery.afterTurn"));
    else if (written) hints.push(t("library.delivery.written"));
    const canLaunch = agent?.launch?.readiness.status === "ready";
    if (canLaunch) hints.push(t("library.delivery.session"));
    if (!receipt && (!canLaunch || (entry?.pluginBundle && native?.enabled))) hints.push(t("library.delivery.pending"));
  }
  return {
    label: agent?.name ?? "",
    logo: agent?.logo,
    reason: issue ? t(issue) : undefined,
    hint: hints.join(" · "),
    problem: issueText,
    path:
      problem?.path ??
      (enabled ? (receipt?.path ?? instructionFile?.path) : undefined) ??
      (enabled && written && native && entry && !slot ? native.paths[entry.resource.kind] : undefined),
  };
}

/** Aggregate global Skill projections and outstanding project deliveries owned by this Host.
 * A native write says nothing about the running Agent's current turn. */
export function pluginSkillDeliveries(
  entries: readonly LibraryEntry[],
  status: NativeSyncStatus | null | undefined,
  primary: string | null | undefined,
) {
  type Delivery = "conflict" | "pending" | "waiting" | "written";
  const state = new Map<string, Delivery>();
  if (!status?.enabled) return state;
  for (const entry of entries) {
    if (!entry.pluginBundle || entry.disabled || entry.offHere || entry.resource.kind !== "skill") continue;
    if (entry.id.includes("~") && entry.id.split("~")[0] !== primary) continue;
    const id = rawLibraryId(entry.id);
    for (const problem of status.problems) {
      if (problem.entryId === id && problem.kind === "skill" && (!problem.workspaceId || problem.pluginSkill))
        state.set(problem.executor, "conflict");
    }
    for (const target of entry.targets) {
      const key = target.executor;
      if (target.mode === "disable" || state.get(key) === "conflict") continue;
      const agent = status.executors.find((item) => item.executor === key);
      if (
        !agent?.enabled ||
        !agent.appliedItems ||
        !agent.installed ||
        agent.gone ||
        !(agent.enabledKinds ?? agent.supportedKinds).includes("skill")
      )
        continue;
      if (
        agent.appliedItems.some(
          (row) =>
            row.waitingForTurn &&
            row.kind === "skill" &&
            row.entryId === id &&
            row.workspaceId === (target.workspaceId ? rawLibraryId(target.workspaceId) : null) &&
            row.syncedAt >= entry.createdAt,
        )
      ) {
        if (state.get(key) !== "pending") state.set(key, "waiting");
        continue;
      }
      if (target.workspaceId) continue;
      const receipt = agent.appliedItems.find(
        (row) => row.kind === "skill" && row.entryId === id && !row.workspaceId && row.syncedAt >= entry.createdAt,
      );
      // Older Hosts recorded one aggregate index and optional shortcut files.
      // A routed target is verifiable only with an individual revision receipt.
      if (agent.skillRouterState === "routed" && !receipt?.revision) continue;
      const revision = target.pinnedRevision || entry.revision;
      if (receipt?.revision === revision) {
        if (!state.has(key)) state.set(key, "written");
      } else if (!receipt || receipt.revision !== undefined) state.set(key, "pending");
    }
  }
  return state;
}
