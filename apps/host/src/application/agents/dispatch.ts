import {
  type Agent,
  accountBindingPreview,
  type ExecutorBindingTarget,
  type ExecutorInfo,
  type HostPolicyProvider,
  isAllBuiltinSkillsEnabled,
  normalizeBuiltinSkillsPolicy,
  permissionModeAvailable,
  type Schedule,
  type TerminalInfo,
  titleFromText,
} from "@ramulus/core";
import { type ProfileCatalog, resolveAgentAdoption } from "@ramulus/profile";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { LibraryCatalogService } from "../library/catalog.ts";
import type { CommandStore } from "../ports.ts";
import type { DispatchCommand, DispatchWork } from "../scheduling/ports.ts";
import type { AgentAccessService, AgentPrincipal } from "./access.ts";
import { admitAccount, assertSwitchAllowed } from "./account-handoff.ts";
import { conversationLease, poolLeaseReview, previewTarget } from "./account-target.ts";
import { collectWorkspaceEnvContext } from "./env-context.ts";
import {
  readComposerMemory,
  resolveAuthOverride,
  resolveExecutionWithRouting,
  resolveSuitePreview,
} from "./execution-defaults.ts";
import type { Executors } from "./executors.ts";
import { launchPermission } from "./launch-permission.ts";
import { findEffectiveBinding } from "./library-account.ts";
import type { AgentRuntime, TurnStartMeta } from "./runtime.ts";

export interface DispatchContext {
  policyProvider?: HostPolicyProvider | undefined;
  repo: CommandStore;
  executors: Executors;
  runtime: AgentRuntime;
  agentAccess?: AgentAccessService;
  profileCatalog?: ProfileCatalog;
  libraryCatalog?: LibraryCatalogService;
  cliVersion?: string;
  hostName?: string;
  schedules?: () => Schedule[];
  scheduler?: { schedules(): Schedule[] };
  terminals?: { list(): readonly TerminalInfo[] };
  browser?: { cachedReadiness(): { ready: boolean } };
  computer?: { capacityTags(): string[] };
}

export function assertExecutorReady(info: ExecutorInfo): void {
  if (info.readiness.status !== "ready" && info.readiness.status !== "partial") {
    throw new CommandError(
      "executor_not_ready",
      `${info.name} is currently unavailable: ${info.readiness.message ?? info.readiness.status}`,
    );
  }
}

function sameTarget(a: ExecutorBindingTarget, b: ExecutorBindingTarget | undefined): boolean {
  switch (a.kind) {
    case "isolated_profile":
      return b?.kind === a.kind && a.profileId === b.profileId;
    case "host_credential":
      return b?.kind === a.kind && a.credentialId === b.credentialId;
    case "account_pool":
      return b?.kind === a.kind && a.poolId === b.poolId;
    case "native_account":
      return (
        b?.kind === a.kind &&
        a.accountId === b.accountId &&
        a.provider === b.provider &&
        (a.organizationId ?? null) === (b.organizationId ?? null) &&
        (a.workspaceAccountId ?? null) === (b.workspaceAccountId ?? null)
      );
    case "native_default":
      return !b || b.kind === a.kind;
  }
}

/** Validate the concrete launch target both at submission and at dispatch. */
export function prepareWork({ repo, executors, runtime }: DispatchContext, command: DispatchCommand): DispatchWork {
  const agent = command.type === "agent.create" ? null : repo.agent(command.agentId);
  if (agent?.archived) throw new CommandError("archived", "Agent is archived");
  const workspaceId = command.type === "agent.create" ? command.workspaceId : agent?.workspaceId;
  const executor = command.type === "agent.create" ? command.executor : agent?.executor;
  if (!workspaceId || !executor) throw new CommandError("not_found", "Agent not found");
  const workspace = repo.workspace(workspaceId);
  if (!workspace) throw new CommandError("not_found", "Workspace not found");
  if (workspace.archived) throw new CommandError("archived", "Workspace is archived");
  if (workspace.unavailable) throw new CommandError("workspace_unavailable", workspace.unavailable);

  const info = executors.info(executor);
  if (!info) throw new CommandError("not_found", "Executor not found");
  const parent = command.type === "agent.create" && command.parentId ? repo.agent(command.parentId) : null;
  const override =
    command.type === "agent.create"
      ? resolveAuthOverride(executor, command.authBindingOverride, parent)
      : agent?.authBindingOverride;
  if (agent) assertSwitchAllowed({ repo, executors, runtime }, agent);
  if (command.type === "agent.create" && command.expectedDefault) {
    const binding = findEffectiveBinding(repo, workspaceId, executor);
    const current = accountBindingPreview(binding, {
      profile: (id) => repo.agentProfile(id),
      credential: (id) => repo.vaultCredential(id),
      pool: (id) => repo.accountPool(id),
      accounts: info.auth?.accounts,
    });
    const expected = command.expectedDefault;
    if (
      (override && !sameTarget(override, binding?.target)) ||
      expected.bindingId !== current.bindingId ||
      expected.updatedAt !== current.updatedAt ||
      expected.targetRevision !== current.targetRevision ||
      expected.sharedIdentity !== current.sharedIdentity
    )
      throw new CommandError("account_changed", "The default account changed. Review it before sending.");
  }
  if (command.type === "agent.create" && command.carriedContextConsent && !command.carriedContext)
    throw new CommandError("invalid", "The review is only valid for a carried first message.");
  if (override && "expectedRevision" in override && override.expectedRevision !== undefined) {
    const record =
      override.kind === "account_pool"
        ? repo.accountPool(override.poolId)
        : override.kind === "host_credential"
          ? repo.vaultCredential(override.credentialId)
          : repo.agentProfile(override.profileId);
    if (
      !record ||
      ("executor" in record && record.executor !== executor) ||
      (record.configRevision ?? null) !== override.expectedRevision
    ) {
      throw new CommandError("account_changed", "The selected account changed. Review it before sending.");
    }
  }
  // Only a verified independent login can satisfy a missing shared login. Never
  // advance a pool cursor, issue credentials or open a session during preview.
  const selected = override ?? findEffectiveBinding(repo, workspaceId, executor)?.target;
  if (selected?.kind === "account_pool" && agent) {
    const lease = conversationLease(agent, selected.poolId);
    const review =
      lease &&
      poolLeaseReview(repo, repo.accountPool(selected.poolId), lease, {
        workspaceId,
        projectId: workspace.projectId,
      });
    if (review)
      throw new CommandError("account_changed", review.message, { poolId: selected.poolId, reasons: review.reason });
  }
  if (
    info.readiness.status === "needs-login" ||
    selected?.kind === "isolated_profile" ||
    selected?.kind === "native_account"
  ) {
    previewTarget(
      repo,
      info,
      {
        executor,
        workspaceId,
        authBindingOverride: override,
        poolLease: agent?.poolLease,
        model:
          command.type === "agent.create"
            ? (command.model ?? (parent?.executor === executor ? parent.model : null))
            : (agent?.model ?? null),
      },
      Date.now(),
      agent ? { runtime, agent } : undefined,
    );
  } else {
    assertExecutorReady(info);
  }
  if (command.type === "agent.goal") runtime.assertGoalAvailable(command);
  if (command.type === "agent.create" || command.type === "agent.send") {
    runtime.validateAttachments(workspaceId, executor, command.attachments);
  } else if (command.type === "agent.followUp.continue" && agent) {
    const item = repo.item(command.itemId);
    if (item?.agentId === agent.id && item.kind === "follow_up" && item.attachments?.length) {
      runtime.validateAttachments(workspaceId, executor, item.attachments);
    }
  }
  if (command.type === "agent.create") {
    if (command.startAsGoal) {
      if (!info.capabilities.goals) throw new CommandError("unsupported", "Native goals unavailable");
      if (
        !/^\/goal\s+\S/i.test(command.text) ||
        command.text.replace(/^\/goal\s+/i, "").trim().length > 16_000 ||
        command.attachments?.length ||
        command.carriedContext
      )
        throw new CommandError("invalid", "A goal requires a text objective");
    }
    if (command.permissionMode && !permissionModeAvailable(info.capabilities, command.permissionMode)) {
      throw new CommandError("unsupported", `${info.name} does not support this permission mode`);
    }
    if (command.parentId) {
      if (!parent) throw new CommandError("not_found", "Parent Agent not found");
      if (parent.archived) throw new CommandError("archived", "Parent Agent is archived");
      if (runtime.isStopping(parent.id)) {
        throw new CommandError("parent_interrupted", "Parent Agent stop was requested; cannot launch child Agent");
      }
      if (parent.workspaceId !== workspaceId) {
        throw new CommandError(
          "invalid",
          "Child Agent with parentId must be in the same workspace as its parent; omit parentId or use agent.delegate for cross-workspace or cross-project dispatch",
        );
      }
    }
    if (command.carriedContext) {
      const srcAgent = repo.agent(command.carriedContext.sourceAgentId);
      if (!srcAgent) throw new CommandError("not_found", "Source Agent not found");
      if (!repo.workspace(srcAgent.workspaceId)) {
        throw new CommandError("not_found", "Source Agent workspace not found");
      }
      const upToTurnId = command.carriedContext.upToTurnId;
      if (upToTurnId) {
        const targetTurn = repo.turn(upToTurnId);
        const exists = Boolean(targetTurn && targetTurn.agentId === srcAgent.id && targetTurn.index > 0);
        if (!exists) throw new CommandError("not_found", "Specified fork turn not found");
      }
    }
  }
  return { command, workspaceId, executor, agentId: agent?.id ?? null };
}

/** This function runs inside the transaction which claims the work and commits its receipt. */
export function dispatchWork(
  ctx: DispatchContext,
  command: DispatchCommand,
  now: number,
  callerPrincipal: AgentPrincipal | null = null,
  turnMeta?: TurnStartMeta,
  options?: { skipPrepare?: boolean },
) {
  if (!options?.skipPrepare) prepareWork(ctx, command);
  const { repo, runtime } = ctx;
  runtime.assertOpen();
  if (command.type === "agent.followUp.continue") {
    const turn = runtime.continueFollowUps(command.agentId, command.itemId);
    return { agentId: command.agentId, turnId: turn.id };
  }
  if (command.type === "agent.goal") {
    const { agentId, nativeId, action } = command;
    if (action.kind !== "set") throw new CommandError("invalid", "Only a new goal can start an interactive turn");
    const turn = runtime.startTurn(
      agentId,
      {
        text: `/goal ${action.objective}`,
        mentions: [{ kind: "command", ref: "goal", label: "goal" }],
      },
      { initialGoal: { action, nativeId } },
    );
    return { agentId, turnId: turn.id };
  }
  if (command.type === "agent.send") {
    const turn = runtime.startTurn(
      command.agentId,
      {
        text: command.text,
        mentions: command.mentions,
        ...(command.attachments?.length ? { attachments: command.attachments } : {}),
      },
      turnMeta,
    );
    return { agentId: command.agentId, turnId: turn.id };
  }
  const workspace = repo.workspace(command.workspaceId);
  if (!workspace) throw new CommandError("not_found", "Workspace not found");

  const lookupCatalog = ctx.libraryCatalog ?? ctx.profileCatalog;
  const suite = command.suite ? (lookupCatalog?.getSuite(command.suite) ?? null) : null;
  const effectiveProfileName = command.profile ?? suite?.orchestration.entryProfile ?? null;
  const profile = effectiveProfileName
    ? (lookupCatalog?.getProfile(effectiveProfileName, suite?.name ?? null) ?? null)
    : null;
  const settings = repo.librarySettings();

  const parentAgent = command.parentId ? repo.agent(command.parentId) : null;
  const execution = resolveExecutionWithRouting({
    parent: parentAgent,
    requestedExecutor: command.executor,
    requestedModel: command.model,
    requestedEffort: command.effort,
    requestedFast: command.fast,
    requestedAuthBindingOverride: command.authBindingOverride,
    suiteName: suite?.name ?? command.suite ?? null,
    profile,
    capabilityRouting: settings.capabilityRouting,
    composerMemory: parentAgent ? readComposerMemory(repo) : null,
    workspaceId: command.workspaceId,
    isRemote: false,
    executors: ctx.executors,
  });

  const coordinationId =
    command.coordinationId ??
    (parentAgent ? (parentAgent.coordinationId ?? parentAgent.id) : (callerPrincipal?.rootAgentId ?? null));

  if (command.pairedDispatch && !command.permissionMode)
    throw new CommandError("invalid", "Paired dispatch requires a permission mode");
  const effectivePermissionMode = launchPermission(repo, ctx.executors, ctx.policyProvider, {
    action: command.type,
    workspaceId: command.workspaceId,
    executor: execution.executor,
    explicit: command.permissionMode,
    ceiling: callerPrincipal?.permissionMode,
    readOnly: profile?.access === "read-only",
  });

  let allowedPeerHostIds: string[] | undefined;
  if (command.allowedPeerHostIds && command.allowedPeerHostIds.length > 0) {
    if (callerPrincipal) {
      allowedPeerHostIds =
        effectivePermissionMode === "read-only"
          ? []
          : [...new Set(command.allowedPeerHostIds.filter((id) => callerPrincipal.allowedPeerHostIds.includes(id)))];
    } else if (ctx.agentAccess) {
      allowedPeerHostIds = ctx.agentAccess.validateAllowedPeerHostIds(
        command.allowedPeerHostIds,
        effectivePermissionMode,
      );
    } else {
      allowedPeerHostIds = [...new Set(command.allowedPeerHostIds)];
    }
  } else if (effectivePermissionMode !== "read-only") {
    const peerSource =
      callerPrincipal ??
      (parentAgent && !parentAgent.scopeFence ? ctx.agentAccess?.principalForAgent(parentAgent.id) : null);
    if (peerSource?.allowedPeerHostIds.length) allowedPeerHostIds = [...peerSource.allowedPeerHostIds];
  }

  const effectiveBuiltinSkills = normalizeBuiltinSkillsPolicy(command.builtinSkills ?? settings.builtinSkills);
  const initialGoal = command.startAsGoal ? command.text.replace(/^\/goal\s+/i, "").trim() : undefined;
  const fallbackTitle = initialGoal || command.text.trim() || command.attachments?.[0]?.name || "New chat";
  const agent: Agent = {
    id: newId("a"),
    workspaceId: command.workspaceId,
    title: titleFromText(fallbackTitle),
    titleSource: "default",
    executor: execution.executor,
    model: execution.model,
    effort: execution.effort,
    ...(execution.fast !== undefined ? { fast: execution.fast } : {}),
    ...(execution.authBindingOverride !== undefined ? { authBindingOverride: execution.authBindingOverride } : {}),
    permissionMode: effectivePermissionMode,
    ...(allowedPeerHostIds && allowedPeerHostIds.length > 0 ? { allowedPeerHostIds } : {}),
    parentId: command.parentId,
    ...(callerPrincipal && !command.parentId ? { spawnedByAgentId: callerPrincipal.agentId } : {}),
    forkOf: null,
    profile: effectiveProfileName,
    suite: command.suite ?? null,
    ...(command.graphLaunchMode ? { graphLaunchMode: command.graphLaunchMode } : {}),
    ...(isAllBuiltinSkillsEnabled(effectiveBuiltinSkills) ? {} : { builtinSkills: effectiveBuiltinSkills }),
    coordinationId,
    assignmentId: command.assignmentId ?? null,
    state: "pending",
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: now,
    updatedAt: now,
  };
  const { accountAdmission, bundle } = admitAccount(ctx, agent, command, now, callerPrincipal, turnMeta);
  repo.saveAgent(agent);

  const resolvedRosterSummary = suite
    ? resolveSuitePreview({
        suite,
        getProfile: (name, suiteName) => lookupCatalog?.getProfile(name, suiteName) ?? null,
        executors: ctx.executors,
        capabilityRouting: settings.capabilityRouting,
        composerMemory: readComposerMemory(repo),
        workspaceId: agent.workspaceId,
        parentExecutor: agent.executor,
      }).roles.flatMap((r) =>
        r.resolvedExecutor !== null ? [{ role: r.role, archetype: r.archetype, executor: r.resolvedExecutor }] : [],
      )
    : undefined;
  const computerTags = ctx.computer?.capacityTags() ?? [];
  const computerReady = computerTags.length > 0;
  const computerLiveReady = computerTags.includes("computer:live");
  const boundComputer = command.computerSessionId ? repo.computerSession(command.computerSessionId) : null;
  const guidanceScenario =
    command.guidanceScenario ??
    (command.browserSessionId
      ? "browser"
      : command.computerSessionId
        ? boundComputer?.mode === "live" && computerLiveReady
          ? "computer_live"
          : "computer"
        : agent.suite || agent.profile
          ? "orchestration"
          : "default");
  const resolved = resolveAgentAdoption({
    workspaceId: agent.workspaceId,
    executor: agent.executor,
    cliVersion: ctx.cliVersion ?? "0.0.1",
    libraryEntries: repo.library(),
    readOnly: agent.permissionMode === "read-only",
    guidanceScenario,
    envContext: collectWorkspaceEnvContext(repo, ctx.hostName, workspace, {
      schedules: ctx.schedules?.() ?? ctx.scheduler?.schedules(),
      terminals: ctx.terminals?.list(),
      browserReady: ctx.browser?.cachedReadiness().ready,
      computerReady,
      computerLiveReady,
      boundBrowserSessionId: command.browserSessionId ?? null,
      boundComputerSessionId: command.computerSessionId ?? null,
    }),
    suiteName: agent.suite ?? null,
    profileName: agent.profile ?? null,
    ...(agent.graphLaunchMode ? { graphLaunchMode: agent.graphLaunchMode } : {}),
    ...(resolvedRosterSummary ? { resolvedRosterSummary } : {}),
    activeInstructionSetId: settings.activeInstructionSetId,
    instructionSets: settings.instructionSets,
    resolveRevision: (entryId, rev) => repo.libraryEntryRevision(entryId, rev),
    ...(settings.skillRouter.enabled ? { skillRouter: settings.skillRouter } : {}),
    builtinSkillsPolicy: effectiveBuiltinSkills,
    now,
    ...(ctx.profileCatalog ? { catalog: ctx.profileCatalog } : {}),
  });
  repo.saveLibraryAdoption(agent.id, resolved.adoption);

  if (bundle) {
    const turn0Id = newId("t");
    repo.saveTurn({
      id: turn0Id,
      agentId: agent.id,
      index: 0,
      status: "completed",
      startedAt: now,
      endedAt: now,
      message: null,
    });
    repo.saveItem({
      id: newId("i"),
      agentId: agent.id,
      turnId: turn0Id,
      order: 0,
      createdAt: now,
      kind: "carried_context",
      bundle,
      reason: "handoff",
      deliveryStatus: "pending",
      injectedTurnId: null,
    });
  }

  const meta = { ...turnMeta, accountAdmission };
  const turn = runtime.startTurn(
    agent.id,
    {
      text: command.text,
      mentions: command.mentions,
      ...(command.attachments?.length ? { attachments: command.attachments } : {}),
    },
    initialGoal ? { ...meta, initialGoal: { action: { kind: "set", objective: initialGoal }, nativeId: null } } : meta,
  );
  return { agentId: agent.id, turnId: turn.id };
}
