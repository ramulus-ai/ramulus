import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type AccountChange,
  type AccountImpact,
  type AccountPool,
  type AccountReadback,
  type ExecutorAuthInfo,
  type ExecutorBinding,
  type ExecutorBindingLaunchUpdate,
  type ExecutorBindingTarget,
  type ExecutorBindingUpsertInput,
  type ProfileProbeResult,
  readAccountReviewImpact,
  selectExecutorBinding,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import { bindingConflict, pendingRevision, rememberPreview } from "./binding-conflict.ts";

/** An executor's default probe can be for a profile, pool, or gateway instead of the native store. */
export function probesNativeAccount(repo: Pick<CommandStore, "executorBindings">, executor: string) {
  const binding = repo.executorBindings(executor).find((item) => item.scope.kind === "executor_default");
  return (
    !binding ||
    ((binding.target.kind === "native_default" || binding.target.kind === "native_account") &&
      !Object.keys(binding.envOverrides).length)
  );
}

export function accountReadback(
  action: "switch" | "logout",
  request: {
    accountId?: string | null | undefined;
    provider?: string | null | undefined;
    workspaceAccountId?: string | null | undefined;
  },
  auth: ExecutorAuthInfo | ProfileProbeResult | null | undefined,
): AccountReadback {
  if (!auth || auth.state === "unknown" || request.workspaceAccountId) return "unknown";
  if (auth.state === "unauthenticated") return action === "logout" ? "observed" : "mismatch";
  const accounts = "accounts" in auth ? auth.accounts : auth.account ? [auth.account] : [];
  const id = "activeAccountId" in auth ? auth.activeAccountId : auth.account?.id;
  if (action === "switch") {
    if (!id || auth.state !== "authenticated") return "unknown";
    const active = accounts.find((item) => item.id === id);
    if (request.provider && !active) return "unknown";
    if (request.provider && active?.provider !== request.provider) return "mismatch";
    if (active && (!active.isActive || active.status === "expired" || active.status === "invalid")) return "mismatch";
    return id === request.accountId ? "observed" : "mismatch";
  }
  if (!request.accountId && !request.provider) return auth.state === "authenticated" ? "mismatch" : "unknown";
  if (
    accounts.some(
      (a) =>
        (!request.accountId || a.id === request.accountId) && (!request.provider || a.provider === request.provider),
    )
  )
    return "mismatch";
  // A single active account or an incomplete probe cannot prove that another account was removed.
  return "accounts" in auth && auth.topology === "multi-provider" && auth.state === "authenticated" && accounts.length
    ? "observed"
    : "unknown";
}

function summary(b: ExecutorBinding | null | undefined): AccountImpact["binding"] {
  return b
    ? {
        id: b.id,
        updatedAt: b.updatedAt,
        scope: b.scope,
        target: b.target,
        ...(b.inheritAuth ? { inheritAuth: true } : {}),
        customBinary: !!b.customBinary,
        environmentKeys: Object.keys(b.envOverrides),
      }
    : null;
}

function prepareBinding(repo: CommandStore, input: ExecutorBindingUpsertInput | ExecutorBindingLaunchUpdate) {
  const current = repo.executorBindings(input.executor).find((b) => isDeepStrictEqual(b.scope, input.scope));
  const removed = current ? null : repo.removedBindingRevision(input.executor, input.scope);
  let target: ExecutorBindingTarget;
  let inheritAuth: boolean | undefined;
  let envOverrides: Record<string, string>;
  if ("target" in input) {
    target = input.target;
    if (input.inheritAuth && target.kind !== "native_default")
      throw new CommandError("invalid", "An inherited binding cannot also select an account");
    // Older editors echo native_default without understanding launch-only records.
    inheritAuth = target.kind === "native_default" && (input.inheritAuth ?? current?.inheritAuth);
    envOverrides = input.envOverrides ?? current?.envOverrides ?? {};
  } else {
    target = current?.target ?? { kind: "native_default" };
    inheritAuth = current ? current.inheritAuth : true;
    envOverrides = { ...current?.envOverrides };
    for (const [key, value] of Object.entries(input.envPatch ?? {})) {
      if (value === null) delete envOverrides[key];
      else envOverrides[key] = value;
    }
  }
  const next: ExecutorBinding = {
    id: current?.id ?? `bind_${randomUUID().slice(0, 10)}`,
    executor: input.executor,
    scope: input.scope,
    target,
    ...(inheritAuth ? { inheritAuth: true } : {}),
    envOverrides,
    customBinary: input.customBinary === undefined ? (current?.customBinary ?? null) : input.customBinary,
    updatedAt: Math.max(Date.now(), (current?.updatedAt ?? removed ?? 0) + 1),
  };
  const changed = !current || !isDeepStrictEqual(current, { ...next, updatedAt: current.updatedAt });
  return { current, next: changed ? next : current, changed, removed };
}

/** Legacy writes can add new settings but cannot replace saved values or restore cleared fields. */
export function prepareDirectBinding(
  repo: CommandStore,
  input: ExecutorBindingUpsertInput | ExecutorBindingLaunchUpdate,
) {
  const prepared = prepareBinding(repo, input);
  const { current, next, removed } = prepared;
  if (input.expectedRevision !== undefined)
    return input.expectedRevision === (current?.updatedAt ?? null) ? prepared : null;
  if (!current) return removed === null ? prepared : null;
  if (!prepared.changed) return prepared;
  if (
    !isDeepStrictEqual(current.target, next.target) ||
    current.inheritAuth !== next.inheritAuth ||
    (current.customBinary != null && current.customBinary !== next.customBinary) ||
    Object.entries(current.envOverrides).some(([key, value]) => next.envOverrides[key] !== value)
  )
    return null;
  const cleared = repo.clearedBindingLaunch(current);
  if (
    (cleared?.customBinary && current.customBinary == null && next.customBinary != null) ||
    cleared?.envKeys.some((key) => !Object.hasOwn(current.envOverrides, key) && Object.hasOwn(next.envOverrides, key))
  )
    return null;
  return prepared;
}

/** Dropping authentication must never drop a scoped launch configuration. */
function withoutAccount(binding: ExecutorBinding): ExecutorBinding | null {
  if (binding.inheritAuth) return binding;
  if (!binding.customBinary && !Object.keys(binding.envOverrides).length) return null;
  return {
    ...binding,
    target: { kind: "native_default" },
    inheritAuth: true,
    updatedAt: Math.max(Date.now(), binding.updatedAt + 1),
  };
}

export function restoreBindingInheritance(repo: CommandStore, binding: ExecutorBinding) {
  const launch = withoutAccount(binding);
  if (!launch) repo.deleteExecutorBinding(binding.id);
  else if (launch !== binding) repo.saveExecutorBinding(launch);
  return launch;
}

function required<T>(value: T | null | undefined, name: string): T {
  if (!value) throw new CommandError("not_found", `${name} not found`);
  return value;
}

/** Resolve without probing an executor, acquiring a lease or loading any secrets. */
function targetRevision(repo: CommandStore, executor: string, target: ExecutorBindingTarget): unknown {
  switch (target.kind) {
    case "account_pool": {
      const pool = required(repo.accountPool(target.poolId), "Account pool");
      if (pool.executor !== executor) throw new CommandError("invalid", "Account pool belongs to a different executor");
      return [pool.configRevision, pool.updatedAt, pool.members.map((m) => targetRevision(repo, executor, m.target))];
    }
    case "isolated_profile": {
      const profile = required(repo.agentProfile(target.profileId), "Profile");
      if (profile.executor !== executor) throw new CommandError("invalid", "Profile belongs to a different executor");
      return profile.configRevision ?? profile.updatedAt;
    }
    case "host_credential": {
      const credential = required(repo.vaultCredential(target.credentialId), "Credential");
      if (credential.kind === "mcp_secret")
        throw new CommandError("invalid", "MCP credentials cannot be used for executor sign-in");
      return credential.configRevision ?? credential.updatedAt;
    }
    default:
      return null;
  }
}

interface AccountPoolActions {
  prepareUpdate: (pool: AccountPool, patch: Extract<AccountChange, { action: "updatePool" }>["input"]) => AccountPool;
  update: (id: string, patch: Extract<AccountChange, { action: "updatePool" }>["input"]) => unknown;
  remove: (id: string) => boolean;
}

/** Local reviews have no external effect. Bind, apply and save the public result in one transaction. */
export function applyAccountChange(
  repo: CommandStore,
  pools: AccountPoolActions,
  origin: string,
  request: AccountChange,
  command: { id: string; authority: string; payload: string; hostId: string; dataEpoch: string },
) {
  const { id, authority, payload } = command;
  const digest = createHash("sha256")
    .update(JSON.stringify([origin, "bindings.review", payload]))
    .digest("hex");
  let publish: (() => void) | undefined;
  const result = repo.write(() => {
    const prior = repo.receiptBinding(id);
    if (prior) {
      if (prior.authorityId !== authority || prior.digest !== digest)
        throw new CommandError("command_conflict", "The original account request does not match");
      const receipt = repo.receipt(id);
      if (receipt?.status !== "accepted" || !receipt.result?.accountImpact)
        throw new CommandError("outcome_unknown", "Check the original account change before continuing");
      return { impact: readAccountReviewImpact(receipt.result.accountImpact, request), replayed: true };
    }
    repo.bindReceipt(id, authority, digest);
    const impact = accountChange(repo, pools, origin, request);
    // A pin belongs to the validated request. Only a preview needs native parent identities.
    if (impact.inherited?.target.kind === "native_account") impact.inherited = null;
    if (impact.fallbackBindings?.some((row) => row.binding?.target.kind === "native_account"))
      delete impact.fallbackBindings;
    const recorded =
      impact.binding?.target.kind === "native_account"
        ? { ...impact, binding: { ...impact.binding, target: undefined } }
        : impact;
    repo.saveReceipt({
      commandId: id,
      status: "accepted",
      at: Date.now(),
      result: {
        hostId: command.hostId,
        dataEpoch: command.dataEpoch,
        accountImpact: JSON.stringify(recorded),
        reviewDigest: createHash("sha256").update(payload).digest("hex"),
      },
      error: null,
    });
    if ((request.action === "bind" || request.action === "unbind") && impact.status === "applied" && impact.binding) {
      const row = repo.executorBinding(impact.binding.id);
      if (row && row.updatedAt === impact.binding.updatedAt) publish = pendingRevision(repo, origin, row);
    }
    return { impact, replayed: false };
  });
  publish?.();
  return result;
}

function parentBinding(repo: CommandStore, row: ExecutorBinding, prior = repo.executorBindings(row.executor)) {
  const scope = row.scope;
  if (scope.kind === "executor_default") return null;
  const project = scope.kind === "workspace" ? repo.workspace(scope.workspaceId)?.projectId : null;
  return selectExecutorBinding(
    prior.filter((b) => b.id !== row.id),
    row.executor,
    null,
    project,
  );
}

export function accountChange(
  repo: CommandStore,
  pools: AccountPoolActions,
  origin: string,
  request: AccountChange,
): AccountImpact {
  const { action } = request;
  const base = {
    reviewProtocol: 1 as const,
    action,
    binding: null,
    inherited: null,
    version: null,
    poolId: null,
    affectedBindings: [],
    affectedWorkspaces: [],
    affectedSessions: [],
    leasedSessions: [],
  };
  if (request.action === "resolve") {
    const { executor, workspaceId } = request;
    const ws = required(repo.workspace(workspaceId), "Workspace");
    const available = repo.executorBindings(executor);
    const selected = selectExecutorBinding(available, executor, workspaceId, ws.projectId);
    const inherited = selectExecutorBinding(
      available.filter((b) => b.id !== selected?.id),
      executor,
      workspaceId,
      ws.projectId,
    );
    return {
      ...base,
      executor,
      status: "resolved",
      binding: selected?.inheritAuth ? null : summary(selected),
      inherited: inherited?.inheritAuth ? null : summary(inherited),
      poolId: selected?.target.kind === "account_pool" ? selected.target.poolId : null,
    };
  }

  const prepared = request.action === "bind" ? prepareBinding(repo, request.input) : null;
  const existing =
    request.action === "unbind" ? required(repo.executorBinding(request.id), "Binding") : prepared?.current;
  if (request.action === "bind" || request.action === "unbind") {
    const revision = request.action === "bind" ? request.input.expectedRevision : request.expectedRevision;
    if (revision !== undefined && revision !== (existing?.updatedAt ?? null)) {
      const selected = existing ?? prepared?.next;
      const parent = request.version && selected ? parentBinding(repo, selected) : undefined;
      throw bindingConflict(repo, origin, request, "revision", existing, parent);
    }
  }
  const pool =
    request.action === "updatePool" || request.action === "removePool"
      ? required(repo.accountPool(request.id), "Account pool")
      : null;
  const binding = prepared?.next ?? existing;
  const executor = required(pool?.executor ?? binding?.executor, "Executor");
  const nextPool = pool && request.action === "updatePool" ? pools.prepareUpdate(pool, request.input) : null;
  const revisions: unknown[] = [];
  if (prepared) {
    const scope = prepared.next.scope;
    if (scope.kind === "workspace") required(repo.workspace(scope.workspaceId), "Workspace");
    if (scope.kind === "project") required(repo.project(scope.projectId), "Project");
    // A preview from before another window created and removed an override is stale too.
    if (prepared.removed !== null) revisions.push(["removed", prepared.removed]);
    revisions.push(targetRevision(repo, executor, prepared.next.target));
  }
  if (request.action === "updatePool" && pool) {
    const unique = new Set<string>(),
      ids = new Set<string>();
    for (const m of request.input.members ?? pool.members) {
      const key = JSON.stringify(m.target);
      if (unique.has(key) || (m.id && ids.has(m.id))) throw new CommandError("invalid", "Repeated pool member");
      unique.add(key);
      if (m.id) ids.add(m.id);
      revisions.push(targetRevision(repo, executor, m.target));
    }
  }
  const prior = repo.executorBindings(executor);
  const after = prepared ? [...prior.filter((b) => b.id !== existing?.id), prepared.next] : prior;
  const affected = pool
    ? prior.filter((b) => b.target.kind === "account_pool" && b.target.poolId === pool.id)
    : existing
      ? [existing]
      : [];
  const workspaces = repo.workspaces().filter((ws) => {
    const active = selectExecutorBinding(after, executor, ws.id, ws.projectId);
    return (
      !!active &&
      (pool ? active.target.kind === "account_pool" && active.target.poolId === pool.id : active.id === binding?.id)
    );
  });
  const scopeIds = new Set(workspaces.map((ws) => ws.id));
  const removed = new Set(affected.map((b) => b.id));
  const deleting = action === "unbind" || action === "removePool";
  const remaining = deleting
    ? prior.map((b) => (removed.has(b.id) ? withoutAccount(b) : b)).filter((b) => b !== null)
    : after;
  // A project may have no workspaces yet. Include its parent in the review in that case too.
  const inherited = binding ? parentBinding(repo, binding, prior) : null;
  if (inherited && deleting) revisions.push(targetRevision(repo, executor, inherited.target));
  const launchChanges = new Set<string>();
  const fallbacks = new Map<string, ExecutorBinding | null>();
  const seenTargets = new Set<string>();
  for (const w of workspaces) {
    const before = selectExecutorBinding(prior, executor, w.id, w.projectId);
    const next = selectExecutorBinding(remaining, executor, w.id, w.projectId);
    if (deleting) {
      fallbacks.set(w.id, next?.inheritAuth ? null : next);
      if (next && !seenTargets.has(next.id)) {
        revisions.push(targetRevision(repo, executor, next.target));
        seenTargets.add(next.id);
      }
    }
    if (
      (before?.customBinary ?? null) !== (next?.customBinary ?? null) ||
      !isDeepStrictEqual(before?.envOverrides ?? {}, next?.envOverrides ?? {})
    )
      launchChanges.add(w.id);
  }
  const fallbackBindings = deleting
    ? workspaces.map((w) => ({
        workspaceId: w.id,
        binding: summary(fallbacks.get(w.id)),
      }))
    : undefined;
  const agents = repo.agents().filter((a) => a.executor === executor);
  const sessions = agents.filter((a) => {
    if (a.authBindingOverride)
      return !!pool && a.authBindingOverride.kind === "account_pool" && a.authBindingOverride.poolId === pool.id;
    return scopeIds.has(a.workspaceId);
  });
  const launchSettingsSessions = agents.filter((a) => launchChanges.has(a.workspaceId)).map((a) => a.id);
  const leased = pool ? agents.filter((a) => a.poolLease?.poolId === pool.id) : sessions.filter((a) => a.poolLease);
  const { version: expected, reviewProtocol: _protocol, ...intent } = request;
  const version = createHash("sha256")
    .update(
      JSON.stringify([
        origin,
        intent,
        revisions,
        prior,
        pool?.configRevision,
        pool?.updatedAt,
        workspaces.map((w) => [w.id, w.projectId]),
        sessions.map((a) => [a.id, a.workspaceId, a.authBindingOverride]),
        launchSettingsSessions,
        leased.map((a) => [a.id, a.poolLease]),
      ]),
    )
    .digest("hex");
  if (expected !== undefined && expected !== version) {
    if (request.action === "bind" || request.action === "unbind")
      throw bindingConflict(repo, origin, request, "version", existing, inherited);
    throw new CommandError("command_conflict", "Account configuration changed. Preview it again.");
  }
  const members = nextPool?.members ?? pool?.members;
  // Do not advertise a generated ID until the new member has been persisted.
  const knownIds = new Set(pool?.members.map((m) => m.id));
  if (request.action === "updatePool") for (const m of request.input.members ?? []) if (m.id) knownIds.add(m.id);
  const impact: AccountImpact = {
    ...base,
    executor,
    version,
    status:
      (prepared && !prepared.changed) ||
      (request.action === "unbind" && existing?.inheritAuth) ||
      (nextPool && nextPool === pool)
        ? "unchanged"
        : "preview",
    binding: summary(existing),
    inherited: inherited?.inheritAuth ? null : summary(inherited),
    poolId: pool?.id ?? null,
    affectedBindings: affected.map((b) => b.id),
    ...(fallbackBindings ? { fallbackBindings } : {}),
    affectedWorkspaces: [...scopeIds],
    affectedSessions: sessions.map((a) => a.id),
    launchSettingsSessions,
    leasedSessions: leased.map((a) => a.id),
    ...(members
      ? {
          members: members.map((m) => ({
            id: knownIds.has(m.id) ? m.id : null,
            kind: m.target.kind,
            enabled: m.enabled,
          })),
        }
      : {}),
  };
  if (!expected && (request.action === "bind" || request.action === "unbind"))
    rememberPreview(repo, origin, request, version, existing, inherited);
  if (!expected || impact.status === "unchanged") return impact;
  if (prepared) {
    repo.saveExecutorBinding(prepared.next);
    impact.binding = summary(required(repo.executorBinding(prepared.next.id), "Binding"));
  } else if (request.action === "unbind") {
    impact.binding = summary(restoreBindingInheritance(repo, required(existing, "Binding")));
  } else if (request.action === "updatePool") {
    pools.update(request.id, request.input);
    impact.members = required(repo.accountPool(request.id), "Account pool").members.map((m) => ({
      id: m.id,
      kind: m.target.kind,
      enabled: m.enabled,
    }));
  } else if (request.action === "removePool") {
    for (const agent of new Set([...sessions, ...leased])) {
      if (
        agent.authBindingOverride?.kind === "account_pool" ||
        agent.accountTransfer ||
        !["idle", "done", "failed"].includes(agent.state) ||
        ["running", "unknown"].includes(repo.latestTurn(agent.id)?.status ?? "")
      )
        throw new CommandError("command_conflict", "Resolve active conversations and explicit pool references first.");
    }
    for (const binding of affected) restoreBindingInheritance(repo, binding);
    for (const agent of leased) repo.saveAgent({ ...agent, poolLease: null });
    if (!pools.remove(request.id)) throw new CommandError("not_found", "Account pool not found");
    impact.members = [];
  }
  return { ...impact, status: "applied" };
}
