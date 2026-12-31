import { createHash } from "node:crypto";
import {
  type Agent,
  accountPoolMemberTargetKey,
  type CarriedContextBundle,
  type AccountTransferCategory as Category,
  type CommandOf,
  type DeviceGrant,
  type ExecutorInfo,
  type ItemOf,
  isVerifiedMeteredCredential,
  type Turn,
  type TurnAccountAttempt,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { AgentRuntimeStore, CommandStore } from "../ports.ts";
import type { AgentAccessService, AgentPrincipal } from "./access.ts";
import {
  accountHash,
  accountIdentity,
  credentialSubject,
  nativePinKey,
  nativePinSubject,
  previewTarget,
  profileSubject,
  sharedSubjectIdentity,
  type TargetPreview,
} from "./account-target.ts";
import type { ResolvedAgentLaunchAuth } from "./auth-resolver.ts";
import {
  buildCarriedContextBundle,
  estimateTokens,
  extractPreviewLines,
  hasSubmittedContext,
} from "./context-bundle.ts";
import type { DispatchContext } from "./dispatch.ts";
import type { Executors } from "./executors.ts";
import type { TurnStartMeta } from "./runtime.ts";

type HistoryStore = Pick<
  AgentRuntimeStore,
  "agent" | "turns" | "itemsForTurns" | "workspace" | "agentProfile" | "vaultCredential"
> &
  Partial<Pick<CommandStore, "report" | "assignment" | "accountPool" | "executorBindings" | "crossQuestion">>;
type Principal = { subject: string; organization: string | null; identity?: string | null };

type Source = Principal & {
  evidence: string;
  executor: string;
  workspaceId: string;
  targetKey: string | null;
  revision: string | null;
  categories: Category[];
};
type Inventory = Pick<Executors, "info">;
type AccountContext = {
  repo: HistoryStore;
  executors: Inventory;
  runtime: Pick<DispatchContext["runtime"], "previewPoolMember">;
  agentAccess?: AgentAccessService | undefined;
  canReadWorkspace?: ((workspaceId: string) => boolean) | undefined;
};
export type HandoffAccess = {
  queuedAuthority(itemId: string): string | null;
  liveGrant(id: string): Pick<DeviceGrant, "capabilities" | "scope" | "workspaceIds"> | null | undefined;
  activeBrowser(hash: string): boolean;
};
type Provenance = NonNullable<ItemOf<"follow_up">["accountProvenance"]>;
const REVIEW_LIFETIME = 5 * 60_000;

function blocked(): never {
  throw new CommandError("handoff_blocked", "Cannot verify the history and destination. Start an empty conversation.");
}
function changed(): never {
  throw new CommandError("account_changed", "The first message, history or destination changed. Review it again.");
}

function digest(value: unknown) {
  const data = JSON.stringify(value, (_, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
  return createHash("sha256").update(data).digest("hex");
}

function resolvePrincipal(
  repo: HistoryStore,
  executors: Inventory,
  executor: string,
  route: Pick<TurnAccountAttempt, "reference" | "revision" | "route"> & { subject?: string },
): Principal {
  const { reference, revision } = route;
  if (route.route === "isolated_profile" && reference && revision) {
    const profile = repo.agentProfile?.(reference);
    const account = profile?.lastAccountSummary;
    if (
      !profile ||
      profile.executor !== executor ||
      profile.loginUnconfirmed ||
      profile.configRevision !== revision ||
      !account?.id.trim() ||
      !account.provider.trim() ||
      account.authKind === "custom_gateway" ||
      account.provider === "magpie" ||
      !account.stableIdentity ||
      account.status === "invalid" ||
      account.status === "expired" ||
      (account.expiresAt != null && account.expiresAt <= Date.now())
    )
      blocked();
    return {
      subject: profileSubject(profile),
      identity: accountIdentity(account),
      organization: account.organizationId ? accountHash([account.provider, account.organizationId]) : null,
    };
  }
  if (route.route === "host_credential" && reference && revision) {
    const credential = repo.vaultCredential?.(reference);
    if (!credential || credential.configRevision !== revision || !isVerifiedMeteredCredential(credential)) blocked();
    return {
      subject: credentialSubject(executor, credential),
      identity: accountHash(["credential", credential.provider, credential.id, revision, credential.organizationId]),
      organization: credential.organizationId ? accountHash([credential.provider, credential.organizationId]) : null,
    };
  }
  if (
    (route.route === "native_default" || route.route === "native_account") &&
    reference === null &&
    revision === null
  ) {
    const info = executors.info(executor);
    const pinned = route.route === "native_account";
    const matches = info?.auth?.accounts.filter((account) =>
      pinned
        ? account.source === "native_store" && nativePinSubject(executor, account) === route.subject
        : account.isActive,
    );
    const account = matches?.length === 1 ? matches[0] : null;
    if (
      !account?.id.trim() ||
      account.source !== "native_store" ||
      !account.provider.trim() ||
      account.authKind === "custom_gateway" ||
      account.provider === "magpie" ||
      !account.stableIdentity ||
      info?.readiness.catalogFallback ||
      info?.auth?.state !== "authenticated" ||
      (pinned ? !info.auth.canPinAccount : info.auth.activeAccountId && info.auth.activeAccountId !== account.id) ||
      account.status === "invalid" ||
      account.status === "expired" ||
      (account.expiresAt != null && account.expiresAt <= Date.now())
    )
      blocked();
    return {
      subject: pinned
        ? nativePinSubject(executor, account)
        : accountHash([executor, "native_default", null, accountIdentity(account)]),
      identity: accountIdentity(account),
      organization: account.organizationId ? accountHash([account.provider, account.organizationId]) : null,
    };
  }
  // Upstream identity is opaque for gateways. A route or a display name is insufficient.
  return blocked();
}

function destination(repo: HistoryStore, executors: Inventory, agent: Agent, target: TargetPreview) {
  return resolvePrincipal(repo, executors, agent.executor, {
    route: target.concrete.kind,
    ...(target.concrete.kind === "native_account"
      ? { subject: accountHash([agent.executor, nativePinKey(target.concrete), null, null]) }
      : {}),
    reference: target.profile?.id ?? target.credential?.id ?? null,
    revision: target.revision,
  });
}

// A pool attempt can be reserved before the adapter has received a message.
// Version-one attempts predate the submitted field and record actual sends.
function submittedAttempts(turn: Turn) {
  return turn.accountAttempts?.filter((attempt) => attempt.submitted !== false) ?? [];
}

function policyKey(route: Pick<TurnAccountAttempt, "route" | "reference">) {
  if (!route.reference) return null;
  if (route.route === "isolated_profile") return `profile:${route.reference}`;
  if (route.route === "host_credential") return `cred:${route.reference}`;
  return null;
}

/** Reconstruct every contributing identity before collecting text. Do not attribute an older
 * turn to today's account or to the most recent successful attempt. Follow inherited excerpts
 * only within the already authorized source workspace. */
function sources(
  repo: HistoryStore,
  executors: Inventory,
  source: Agent,
  cutoff: string | null,
  visible?: (sourceId: string) => boolean,
  activeReports = new Map<string, ReadonlyMap<string, string>>(),
  resolved = new Map<string, Source[]>(),
  replyingTo?: string,
): Source[] {
  const sourceKey = JSON.stringify([source.id, cutoff]);
  const cached = resolved.get(sourceKey);
  if (cached) return cached;
  const workspace = repo.workspace(source.workspaceId);
  if (
    activeReports.has(source.id) ||
    activeReports.size >= 32 ||
    source.archived ||
    !workspace ||
    workspace.archived ||
    workspace.unavailable ||
    (visible && !visible(source.id))
  )
    blocked();
  const turns = repo.turns(source.id);
  const real = turns
    .filter((turn) => turn.index >= (source.accountContextStart ?? 1) && hasSubmittedContext(turn))
    .sort((a, b) => a.index - b.index);
  const end = cutoff ? real.find((turn) => turn.id === cutoff) : real.at(-1);
  if (!end) blocked();
  const result = new Map<string, Source>();
  const verified = new Map<string, Principal>();
  const included = real.filter((turn) => turn.index <= end.index).map((turn) => turn.id);
  const zero = turns.find((turn) => turn.index === 0);
  if (zero && (source.accountContextStart ?? 1) === 1) included.push(zero.id);
  const items = repo.itemsForTurns(source.id, included, false);
  const categories = new Map<string, Set<Category>>();
  for (const item of items) {
    const kinds = categories.get(item.turnId) ?? new Set<Category>(["conversation"]);
    if (item.kind === "user_message" && item.attachments?.length) kinds.add("attachments");
    if (item.kind === "tool_call" || item.kind === "computer_activity" || item.kind === "permission_request")
      kinds.add("tools");
    if (
      item.kind === "agent_report" ||
      item.kind === "delegation" ||
      item.kind === "subagent" ||
      (item.kind === "cross_question" && item.questionId !== replyingTo) ||
      (item.kind === "follow_up" && item.status === "admitted" && item.accountProvenance)
    )
      kinds.add("orchestration");
    categories.set(item.turnId, kinds);
  }
  for (const turn of real) {
    if (turn.index > end.index) continue;
    const attempts = submittedAttempts(turn);
    if (!attempts.length || !turn.executor) blocked();
    const kinds = categories.get(turn.id) ?? new Set<Category>(["conversation"]);
    if (turn.index === 1 && (source.assignmentId || (source.forkOf && !source.forkMode))) kinds.add("orchestration");
    for (const attempt of attempts) {
      const key = JSON.stringify([turn.executor, attempt.route, attempt.reference, attempt.revision, attempt.subject]);
      const actual = verified.get(key) ?? resolvePrincipal(repo, executors, turn.executor, attempt);
      if (attempt.subject !== actual.subject) blocked();
      verified.set(key, actual);
      const evidence = digest([
        source.workspaceId,
        workspace.projectId,
        source.id,
        turn.id,
        turn.index,
        key,
        attempt.poolId,
        attempt.memberId,
        attempt.at,
        actual.subject,
      ]);
      result.set(evidence, {
        ...actual,
        evidence,
        executor: turn.executor,
        workspaceId: source.workspaceId,
        targetKey: policyKey(attempt),
        revision: attempt.revision,
        categories: [...kinds].sort(),
      });
    }
  }
  const history = source.accountHistory;
  const last = submittedAttempts(end).at(-1);
  if (
    !history ||
    !last ||
    (end.index === real.at(-1)?.index &&
      (history.executor !== end.executor ||
        history.reference !== last.reference ||
        history.revision !== last.revision ||
        history.subject !== last.subject ||
        verified.get(JSON.stringify([end.executor, last.route, last.reference, last.revision, last.subject]))
          ?.organization !== history.organization))
  )
    blocked();
  const ownReports = new Map<string, string>();
  activeReports.set(source.id, ownReports);
  const upstream = new Map<string, Set<string | null>>();
  const include = (id: string, through: string | null) => {
    const cutoffs = upstream.get(id) ?? new Set<string | null>();
    cutoffs.add(through);
    upstream.set(id, cutoffs);
  };
  for (const item of items) {
    if (
      item.kind === "carried_context" &&
      item.turnId === zero?.id &&
      !item.switchMeta &&
      !item.skipContext &&
      (item.deliveryStatus !== "skipped" || item.bundle.markdown === "")
    ) {
      if (!item.bundle.upToTurnId) blocked();
      if (repo.agent(item.bundle.sourceAgentId)?.workspaceId !== source.workspaceId) blocked();
      include(item.bundle.sourceAgentId, item.bundle.upToTurnId);
    } else if (item.kind === "agent_report") {
      const report = repo.report?.(item.reportId);
      if (!report || report.assignmentId !== item.assignmentId) blocked();
      if (report.agentId === source.id) {
        if (item.turnId !== zero?.id && item.turnId === report.turnId) ownReports.set(item.reportId, item.turnId);
        continue;
      }
      const worker = repo.agent(report.agentId);
      const assignment = report.assignmentId && repo.assignment?.(report.assignmentId);
      const target = worker && repo.workspace(worker.workspaceId);
      if (
        !worker ||
        !target ||
        !assignment ||
        !report.turnId ||
        assignment.coordinationId !== report.coordinationId ||
        assignment.fromAgent.agentId !== source.id ||
        assignment.fromAgent.workspaceId !== source.workspaceId ||
        assignment.fromAgent.hostId !== workspace.hostId ||
        assignment.targetHostId !== workspace.hostId ||
        assignment.toAgent?.agentId !== worker.id ||
        assignment.toAgent.hostId !== workspace.hostId ||
        assignment.fromAgent.dataEpoch !== assignment.toAgent.dataEpoch ||
        assignment.targetWorkspaceId !== target.id ||
        assignment.toAgent.workspaceId !== target.id ||
        target.hostId !== workspace.hostId ||
        (target.projectId !== workspace.projectId && (!workspace.git || workspace.git.repoKey !== target.git?.repoKey))
      )
        blocked();
      // An answered question can lead back to the coordinator's copy of
      // this worker's report. Only the same report on an already verified
      // submitted turn is covered by the enclosing traversal.
      const workerReports = activeReports.get(worker.id);
      if (workerReports) {
        if (workerReports.get(item.reportId) !== report.turnId) blocked();
        continue;
      }
      include(worker.id, report.turnId);
    } else if (
      item.kind === "cross_question" &&
      item.status === "answered" &&
      item.reply &&
      item.questionId !== replyingTo
    ) {
      const question = repo.crossQuestion?.(item.questionId);
      if (
        !question ||
        question.status !== "answered" ||
        question.reply !== item.reply ||
        question.fromAgent.agentId !== item.fromAgentId ||
        question.toAgent.agentId !== item.toAgentId ||
        question.fromAgent.hostId !== workspace.hostId ||
        question.toAgent.hostId !== workspace.hostId ||
        question.fromAgent.dataEpoch !== question.toAgent.dataEpoch ||
        (item.fromAgentId !== source.id && item.toAgentId !== source.id)
      )
        blocked();
      const asking = item.fromAgentId === source.id;
      const self = asking ? question.fromAgent : question.toAgent;
      const peer = asking ? question.toAgent : question.fromAgent;
      if (self.workspaceId !== source.workspaceId) blocked();
      // A reply may revisit a prior question across workspaces. Bind both
      // endpoints to the saved question and keep the live visibility and
      // submitted-account checks in the recursive traversal below.
      if (peer.workspaceId !== source.workspaceId) {
        const target = repo.workspace(peer.workspaceId);
        if (
          !replyingTo ||
          !visible ||
          !target ||
          target.hostId !== workspace.hostId ||
          target.projectId !== workspace.projectId
        )
          blocked();
      }
      // Both participants have the same card. The reverse edge has already
      // been verified by the enclosing traversal.
      const author = question.repliedBy?.startsWith("agent:") ? question.repliedBy.slice(6) : null;
      for (const id of new Set([peer.agentId, author])) {
        if (!id || id === source.id) continue;
        const other = repo.agent(id);
        if (!other || other.workspaceId !== (id === peer.agentId ? peer.workspaceId : source.workspaceId)) blocked();
        if (activeReports.has(id)) continue;
        const at = id === item.fromAgentId ? question.createdAt : question.answeredAt;
        const through = at !== null ? priorTurn(repo, other, at) : null;
        if (!through) blocked();
        include(id, through.id);
      }
    }
  }
  for (const [id, cutoffs] of upstream) {
    const prior = repo.agent(id);
    if (!prior) blocked();
    for (const until of cutoffs) {
      for (const account of sources(repo, executors, prior, until, visible, activeReports, resolved, replyingTo))
        result.set(account.evidence, account);
    }
  }
  activeReports.delete(source.id);
  const accounts = [...result.values()];
  resolved.set(sourceKey, accounts);
  return accounts;
}

function sameAccount(source: Principal, target: Principal) {
  return source.subject === target.subject || (!!source.identity && source.identity === target.identity);
}

function needsConsent(accounts: Principal[], target: Principal) {
  if (accounts.length === 0) blocked();
  // A route subject is executor-specific. A shared store and an isolated login
  // can represent the same verified provider, account, workspace and organization.
  const others = accounts.filter((source) => !sameAccount(source, target));
  if (others.some((source) => !source.organization || source.organization !== target.organization)) blocked();
  return others.length > 0;
}

/** The planner authorizes a move from the current lease. Rebuilding history
 * can also transmit material from identities that predate that lease. */
function authorizeHistory(
  repo: HistoryStore,
  accounts: Source[],
  agent: Agent,
  route: NonNullable<ResolvedAgentLaunchAuth["accountRoute"]>,
  target: Principal,
  transfer: Agent["accountTransfer"],
) {
  if (!needsConsent(accounts, target)) return;
  const pool = route.poolId && repo.accountPool?.(route.poolId);
  const policy = pool && pool.policy;
  const permitted = (
    workspaceId: string,
    key: string | null,
    revision: string | null,
    categories: Category[],
    memberId?: string | null,
  ) => {
    if (!pool || !policy || pool.executor !== agent.executor || !key || !revision) return false;
    const scope = policy.scope;
    if (
      (scope.kind === "workspace" && scope.workspaceId !== workspaceId) ||
      (scope.kind === "project" && scope.projectId !== repo.workspace(workspaceId)?.projectId) ||
      !pool.members.some(
        (member) =>
          member.enabled && (!memberId || member.id === memberId) && accountPoolMemberTargetKey(member.target) === key,
      )
    )
      return false;
    return policy.contextTransfer.some((entry) => {
      if (entry.targetKey !== key || entry.revision !== revision) return false;
      // An older message grant cannot authorize files, tools or delegated work.
      const allowed: Category[] = entry.categories ?? ["conversation"];
      return categories.every((category) => allowed.includes(category));
    });
  };
  for (const source of accounts) {
    if (sameAccount(source, target)) continue;
    // Runtime checks the one-shot command binding. It applies only to that pair.
    if (transfer && transfer.from === source.subject && transfer.to === target.subject) continue;
    if (
      !route.memberId ||
      source.executor !== agent.executor ||
      !permitted(source.workspaceId, source.targetKey, source.revision, source.categories) ||
      !permitted(agent.workspaceId, policyKey(route), route.revision, source.categories, route.memberId)
    )
      blocked();
  }
}

function priorTurn(repo: HistoryStore, agent: Agent, at = Number.POSITIVE_INFINITY) {
  return repo
    .turns(agent.id)
    .filter(
      (turn) =>
        turn.index > 0 &&
        turn.startedAt <= at &&
        hasSubmittedContext(turn) &&
        (turn.status !== "running" || submittedAttempts(turn).length),
    )
    .sort((a, b) => b.index - a.index)[0];
}

/** A staged switch can be undone or chained. Check the actual target when it
 * would first receive data, including a resumed session on a return switch. */
function checkSwitch(repo: HistoryStore, executors: Inventory, agent: Agent, recipient: () => Principal) {
  const staged = agent.pendingExecutorSwitch;
  const history = agent.accountHistory;
  // A pre-upgrade lease identifies a pool member, not the login that received
  // the history. Reject before accepting a draft and again before delivery.
  if (!history && agent.poolLease && priorTurn(repo, agent)) blocked();
  if (!staged && (!history || history.executor === agent.executor)) return false;
  const last = priorTurn(repo, agent);
  if (!last) {
    if (
      history ||
      agent.pendingNativeFork ||
      staged?.resumeTargetRef ||
      (staged?.fromNativeRef && !staged.skipContext) ||
      staged?.fromPendingNativeFork
    )
      blocked();
    return true;
  }
  if (
    !history ||
    submittedAttempts(last).at(-1)?.subject !== history.subject ||
    (staged && history.executor !== staged.fromExecutor)
  )
    blocked();
  const actual = recipient();
  if (needsConsent(sources(repo, executors, agent, last.id), actual)) blocked();
  const resume = staged ? staged.resumeTargetRef : agent.nativeRef;
  if (resume) {
    if (resume.executor !== agent.executor || agent.nativeRef?.nativeId !== resume.nativeId) blocked();
    const saved = agent.nativeSessions?.find(
      (session) => session.executor === resume.executor && session.nativeId === resume.nativeId,
    );
    const owner = saved && repo.turns(agent.id).find((turn) => turn.index === saved.lastSyncedTurnIndex);
    if (
      owner?.executor !== agent.executor ||
      (saved?.lastSyncedTurnId && saved.lastSyncedTurnId !== owner.id) ||
      submittedAttempts(owner).at(-1)?.subject !== actual.subject
    )
      blocked();
  }
  return true;
}

export function assertSwitchAllowed(ctx: DispatchContext, agent: Agent) {
  checkSwitch(ctx.repo, ctx.executors, agent, () =>
    destination(ctx.repo, ctx.executors, agent, currentTarget(ctx, agent, Date.now())),
  );
}

/** Only store opaque evidence and turn references on the queue. The same
 * check is repeated after queue waits, while opening a session and at send. */
export function assertHandoffTarget(
  ctx: AccountContext,
  fromAgentId: string | null,
  target: Agent,
  caller: AgentPrincipal | null = null,
  options: { questionId?: string; fresh?: boolean } = {},
): Provenance | undefined {
  const origins = new Set(
    [fromAgentId, caller?.agentId, options.questionId ? target.id : null].filter((id): id is string => !!id),
  );
  if (!origins.size) return;
  const question = options.questionId ? ctx.repo.crossQuestion?.(options.questionId) : null;
  const proof: Provenance = {
    sources: [...origins].map((agentId) => {
      const source = ctx.repo.agent(agentId);
      const through =
        source && priorTurn(ctx.repo, source, agentId === question?.fromAgent.agentId ? question.createdAt : undefined);
      if (!through) blocked();
      return { agentId, throughTurnId: through.id, evidence: "" };
    }),
    callerAgentId: caller?.agentId ?? null,
    ...(ctx.canReadWorkspace ? { requiresGrant: true as const } : {}),
    targetStamp: "",
    ...(options.questionId ? { questionId: options.questionId } : {}),
  };
  return handoffEvidence(ctx, target, proof, options.fresh === true).proof;
}

function handoffEvidence(
  ctx: AccountContext,
  target: Agent,
  proof: Provenance,
  fresh: boolean,
  launch?: ResolvedAgentLaunchAuth,
): { proof: Provenance; preview: TargetPreview } {
  if (target.archived || target.pendingExecutorSwitch || target.accountTransfer || target.pendingNativeFork) blocked();
  const preview = currentTarget(ctx, target, Date.now());
  const account = destination(ctx.repo, ctx.executors, target, preview);
  if (launch && launch.accountRoute?.subject !== account.subject) blocked();
  if (!fresh) {
    const history = target.accountHistory;
    const last = priorTurn(ctx.repo, target);
    if (
      !history ||
      history.executor !== target.executor ||
      !last ||
      history.subject !== account.subject ||
      submittedAttempts(last).at(-1)?.subject !== account.subject
    )
      blocked();
  }
  const access = ctx.agentAccess;
  const caller = proof.callerAgentId ? access?.principalForAgent(proof.callerAgentId) : null;
  if (
    proof.callerAgentId &&
    (!caller ||
      !access?.workspaceVisible(caller, target.workspaceId) ||
      (!fresh && !access.agentVisible(caller, target.id)) ||
      (!proof.questionId && (caller.readOnly || caller.scopeFence)))
  )
    blocked();
  if (proof.requiresGrant && !ctx.canReadWorkspace?.(target.workspaceId)) blocked();
  const visible = (id: string) => {
    if (caller && !access?.agentVisible(caller, id)) return false;
    if (!proof.requiresGrant) return true;
    const workspaceId = ctx.repo.agent(id)?.workspaceId;
    return !!workspaceId && ctx.canReadWorkspace?.(workspaceId) === true;
  };
  if (proof.questionId) {
    const q = ctx.repo.crossQuestion?.(proof.questionId);
    if (
      !q ||
      q.fromAgent.agentId !== target.id ||
      q.fromAgent.workspaceId !== target.workspaceId ||
      q.fromAgent.hostId !== q.toAgent.hostId ||
      q.fromAgent.dataEpoch !== q.toAgent.dataEpoch ||
      q.toAgent.workspaceId !== ctx.repo.agent(q.toAgent.agentId)?.workspaceId ||
      !proof.sources.some((source) => source.agentId === q.toAgent.agentId) ||
      (proof.targetStamp &&
        (q.status !== "answered" ||
          (q.repliedBy?.startsWith("agent:") ? q.repliedBy.slice(6) : null) !== proof.callerAgentId)) ||
      (caller && caller.agentId !== q.toAgent.agentId && (caller.readOnly || caller.scopeFence))
    )
      blocked();
  }
  const checked = proof.sources.map(({ agentId, throughTurnId }) => {
    const source = ctx.repo.agent(agentId);
    if (!source) blocked();
    const accounts = sources(
      ctx.repo,
      ctx.executors,
      source,
      throughTurnId,
      visible,
      undefined,
      undefined,
      proof.questionId,
    );
    if (needsConsent(accounts, account)) blocked();
    return { agentId, throughTurnId, evidence: digest(accounts.map((account) => account.evidence).sort()) };
  });
  return {
    proof: { ...proof, sources: checked, targetStamp: digest([target.id, targetStamp(target, preview), account]) },
    preview,
  };
}

export function handoffAdmission(
  ctx: AccountContext,
  target: Agent,
  proof: Provenance,
  fresh = false,
): AccountAdmission {
  const expected = digest(proof);
  const initial = handoffEvidence(ctx, target, proof, fresh);
  if (digest(initial.proof) !== expected) blocked();
  const admission: AccountAdmission = (latest, launch) =>
    !!launch?.accountRoute &&
    latest.id === target.id &&
    digest(handoffEvidence(ctx, latest, proof, fresh, launch).proof) === expected;
  admission.provenance = true;
  return withPoolClaim(admission, initial.preview);
}

function targetStamp(agent: Agent, preview: TargetPreview) {
  return digest([
    agent.workspaceId,
    preview.projectId,
    agent.executor,
    agent.model,
    agent.permissionMode,
    agent.allowedPeerHostIds,
    agent.authBindingOverride,
    preview.scope,
    preview.bindingId,
    preview.bindingUpdatedAt,
    preview.launchSettings,
    preview.concrete,
    preview.revision,
    preview.poolId,
    preview.poolRevision,
    preview.memberId,
    preview.memberTargetKey,
    accountIdentity(preview.profile?.lastAccountSummary),
    sharedSubjectIdentity(preview.shared),
    preview.shared?.stableIdentity,
  ]);
}

function targetStore(repo: HistoryStore) {
  if (!repo.accountPool || !repo.executorBindings || !repo.agentProfile || !repo.vaultCredential) blocked();
  return {
    workspace: (id: string) => repo.workspace(id),
    executorBindings: repo.executorBindings.bind(repo),
    accountPool: repo.accountPool.bind(repo),
    agentProfile: repo.agentProfile.bind(repo),
    vaultCredential: repo.vaultCredential.bind(repo),
  };
}

function currentTarget(ctx: AccountContext, agent: Agent, now: number) {
  const info = ctx.executors.info(agent.executor);
  if (!info) {
    throw new CommandError("executor_not_ready", "The selected executor is unavailable.");
  }
  return previewTarget(targetStore(ctx.repo), info, agent, now, { runtime: ctx.runtime, agent });
}

function bundleDigest(bundle: CarriedContextBundle) {
  const { createdAt: _, ...content } = bundle;
  return digest(content);
}

function firstBundle(
  ctx: DispatchContext,
  source: Agent,
  agent: Agent,
  request: NonNullable<CommandOf<"agent.create">["carriedContext"]>,
  now: number,
) {
  const workspace = ctx.repo.workspace(source.workspaceId);
  if (!workspace) blocked();
  const sameModel = agent.executor === source.executor && (agent.model === null || agent.model === source.model);
  const bundle = buildCarriedContextBundle({
    agent: source,
    workspace,
    turns: ctx.repo.turns(source.id),
    items: ctx.runtime.items(source.id),
    upToTurnId: request.upToTurnId ?? null,
    preset: request.preset ?? "standard",
    targetContextWindow: sameModel
      ? (source.lastContextUsage?.contextWindow ?? source.usage?.contextWindow ?? null)
      : null,
    now,
  });
  const markdown = request.markdownOverride;
  return markdown == null
    ? bundle
    : {
        ...bundle,
        markdown,
        estimatedTokens: estimateTokens(markdown),
        previewLines: extractPreviewLines(markdown),
      };
}

/** The command store reserves the confirming ID before admission in the same transaction as
 * the first turn. The original receipt is read-only. A different ID cannot claim this review,
 * and retries of the bound ID recover its receipt instead of delivering a second time. */
function reviewFirstSend(
  repo: CommandStore,
  command: CommandOf<"agent.create">,
  target: TargetPreview,
  stamp: string,
  accounts: Source[],
  recipient: Principal,
  collect: () => CarriedContextBundle,
  now: number,
  manual: boolean,
) {
  const { commandId, carriedContextConsent, ...intent } = command;
  if (!needsConsent(accounts, recipient)) {
    if (carriedContextConsent) changed();
    return collect();
  }
  const actor = repo.receiptBinding(commandId)?.authorityId;
  if (!manual || !actor || /^(agent|companion):/.test(actor) || command.pairedDispatch) blocked();
  const bundle = collect();
  const fingerprint = digest([intent, accounts, recipient, stamp, bundleDigest(bundle)]);
  if (!carriedContextConsent) {
    throw new CommandError("handoff_confirmation_required", "Confirm the first message to this account.", {
      confirmCommandId: newId("carry"),
      fingerprint,
      through: String(bundle.upToTurnIndex),
      targetKind: target.concrete.kind,
      targetReference: target.profile?.id ?? target.credential?.id ?? "",
      billing: target.credential
        ? "metered"
        : (target.profile?.lastAccountSummary ?? target.shared)?.authKind === "subscription_oauth"
          ? "subscription"
          : "unknown",
    });
  }
  const id = carriedContextConsent.reviewCommandId;
  const review = repo.receipt(id);
  if (
    repo.receiptBinding(id)?.authorityId !== actor ||
    review?.status !== "rejected" ||
    review.error?.code !== "handoff_confirmation_required" ||
    review.result?.confirmCommandId !== commandId ||
    review.result.fingerprint !== fingerprint ||
    now < review.at ||
    now - review.at >= REVIEW_LIFETIME
  )
    changed();
  return bundle;
}

/** Ephemeral first-attempt guard. Never serialized, restored after restart or shared with agent.send. */
export type AccountAdmission = ((
  agent: Agent,
  launch: ResolvedAgentLaunchAuth | undefined,
  pending: CarriedContextBundle | null,
) => boolean) & {
  provenance?: true;
  peerAssignmentId?: string;
  poolClaim?: Pick<NonNullable<Turn["poolRecovery"]>, "poolId" | "poolRevision" | "memberId" | "memberRevision">;
};

function withPoolClaim(admission: AccountAdmission, target: TargetPreview): AccountAdmission {
  if (target.poolId && target.memberId) {
    admission.poolClaim = {
      poolId: target.poolId,
      poolRevision: target.poolRevision,
      memberId: target.memberId,
      memberRevision: target.revision,
    };
  }
  return admission;
}

export function admitAccount(
  ctx: DispatchContext,
  agent: Agent,
  command: CommandOf<"agent.create">,
  now: number,
  caller: AgentPrincipal | null,
  meta?: TurnStartMeta,
) {
  const target = currentTarget(ctx, agent, now);
  const stamp = targetStamp(agent, target);
  const request = command.carriedContext;
  let bundle: CarriedContextBundle | null = null;
  let content: string | null = null;
  let recipient: Principal | null = null;
  let manifest: string | null = null;
  const visible = caller
    ? (id: string) => {
        const current = ctx.agentAccess?.principalForAgent(caller.agentId);
        return Boolean(
          current &&
            ctx.agentAccess?.agentVisible(current, id) &&
            ctx.agentAccess.workspaceVisible(current, agent.workspaceId),
        );
      }
    : undefined;
  if (request) {
    const source = ctx.repo.agent(request.sourceAgentId);
    if (!source) blocked();
    recipient = destination(ctx.repo, ctx.executors, agent, target);
    const accounts = sources(ctx.repo, ctx.executors, source, request.upToTurnId ?? null, visible);
    bundle = reviewFirstSend(
      ctx.repo,
      command,
      target,
      stamp,
      accounts,
      recipient,
      () => firstBundle(ctx, source, agent, request, now),
      now,
      !caller && !meta?.origin,
    );
    content = bundleDigest(bundle);
    manifest = digest(accounts);
  }
  const accountAdmission: AccountAdmission = (latest, launch, pending) => {
    const current = currentTarget(ctx, latest, Date.now());
    if (latest.id !== agent.id || targetStamp(latest, current) !== stamp) return false;
    // Pinning this exact selection between admission and launch is expected.
    // Compare identity and revision only, never the lease's bookkeeping.
    const lease = latest.poolLease;
    if (
      lease &&
      (lease.poolId !== target.poolId ||
        lease.memberId !== target.memberId ||
        lease.targetKey !== target.memberTargetKey ||
        (lease.revision ?? null) !== target.revision)
    )
      return false;
    const route = launch?.accountRoute;
    if (
      route &&
      (route.source !== target.scope ||
        route.poolId !== target.poolId ||
        route.memberId !== target.memberId ||
        route.revision !== target.revision ||
        route.reference !== (target.profile?.id ?? target.credential?.id ?? null) ||
        (route.route !== target.concrete.kind && !(target.credential && route.route === "gateway")) ||
        (route.route === "native_default" &&
          route.subject !==
            accountHash([latest.executor, "native_default", null, sharedSubjectIdentity(target.shared)])))
    )
      return false;
    if (!request) return !pending && (!!route || (target.concrete.kind === "native_default" && !target.shared));
    if (
      !recipient ||
      route?.subject !== recipient.subject ||
      !pending ||
      bundleDigest(pending) !== content ||
      digest(destination(ctx.repo, ctx.executors, latest, current)) !== digest(recipient)
    )
      return false;
    const source = ctx.repo.agent(request.sourceAgentId);
    if (!source) return false;
    return digest(sources(ctx.repo, ctx.executors, source, pending.upToTurnId, visible)) === manifest;
  };
  if (meta?.peerAssignmentId && meta.peerAssignmentId === command.assignmentId && !caller && !request)
    accountAdmission.peerAssignmentId = meta.peerAssignmentId;
  return { accountAdmission: withPoolClaim(accountAdmission, target), bundle };
}

/** Also covers queued work, plans, handoff/delegation and deferred forks, which may enter
 * the runtime without going through interactive agent.create. */
export function verifyAccountAdmission(
  repo: AgentRuntimeStore & HistoryStore,
  executors: Inventory,
  agent: Agent,
  launch: ResolvedAgentLaunchAuth | undefined,
  admission?: AccountAdmission,
  transfer?: Agent["accountTransfer"],
): boolean {
  try {
    const pending = repo.pendingCarriedContext(agent.id);
    const bundle = pending && !pending.skipContext && pending.bundle.sourceAgentId !== agent.id ? pending.bundle : null;
    const route = launch?.accountRoute;
    const switching = checkSwitch(repo, executors, agent, () => {
      if (!route) blocked();
      const actual = resolvePrincipal(repo, executors, agent.executor, route);
      if (actual.subject !== route.subject) blocked();
      return actual;
    });
    if (!switching && agent.accountHistory && (!route || agent.accountHistory.subject !== route.subject)) {
      if (!route) return false;
      const actual = resolvePrincipal(repo, executors, agent.executor, route);
      if (
        actual.subject !== route.subject ||
        !actual.organization ||
        actual.organization !== agent.accountHistory.organization
      )
        return false;
      // A deliberate fresh start sends no prior segments. Runtime separately
      // verifies the one-shot transfer and suppresses context reconstruction.
      const last = priorTurn(repo, agent);
      if (!last || submittedAttempts(last).at(-1)?.subject !== agent.accountHistory.subject) return false;
      if (!transfer?.skipContext && !(transfer && pending?.skipContext))
        authorizeHistory(repo, sources(repo, executors, agent, last.id), agent, route, actual, transfer);
    }
    if (!agent.accountHistory && agent.assignmentId) {
      const assignment = repo.assignment?.(agent.assignmentId);
      if (!route) return false;
      // A peer keeps the assignment on the sending Host. Accept only the
      // original, authorized first input and recheck the exact launch route.
      if (!assignment)
        return (
          admission?.peerAssignmentId === agent.assignmentId &&
          !pending &&
          !agent.forkOf &&
          !agent.pendingNativeFork &&
          admission(agent, launch, null)
        );
      const context = assignment.context;
      const related = new Set<string>();
      if (
        assignment.fromAgent.agentId !== "operator" &&
        (context.background ||
          context.decisions.length ||
          context.refs.length ||
          context.constraints.length ||
          context.acceptanceCriteria.length ||
          context.expectedReportFormat ||
          assignment.dispatchMentions?.length)
      )
        related.add(assignment.fromAgent.agentId);
      if (related.size && assignment.fromAgent.hostId !== assignment.targetHostId) return false;
      for (const ref of context.refs) {
        if (ref.kind === "agent") {
          if (ref.agentRef.hostId !== assignment.targetHostId) return false;
          related.add(ref.agentRef.agentId);
        }
        if (ref.kind === "report") {
          const report = repo.report?.(ref.reportId);
          if (!report) return false;
          related.add(report.agentId);
        }
      }
      if (related.size) {
        const actual = resolvePrincipal(repo, executors, agent.executor, route);
        if (route.subject !== actual.subject) return false;
        for (const id of related) {
          const prior = repo.agent(id);
          if (!prior || needsConsent(sources(repo, executors, prior, null), actual)) return false;
        }
      }
    }
    if (admission) {
      if (!admission(agent, launch, bundle)) return false;
      // A first-message review covers its precise bundle. A handoff guard
      // authenticates only its own summary or reply, never an unrelated fork.
      if (!admission.provenance) return true;
    }
    if (agent.pendingNativeFork && !agent.forkOf) return false;
    const sourceId =
      bundle?.sourceAgentId ??
      (agent.pendingNativeFork ||
      (!agent.accountHistory && (agent.forkSourceTurnId || agent.forkMode !== "context_carry"))
        ? agent.forkOf
        : null);
    if (!sourceId) return true;
    const source = repo.agent(sourceId);
    if (!source || !route) return false;
    const actual = resolvePrincipal(repo, executors, agent.executor, route);
    return (
      actual.subject === route.subject &&
      !needsConsent(sources(repo, executors, source, bundle?.upToTurnId ?? agent.forkSourceTurnId ?? null), actual)
    );
  } catch {
    return false;
  }
}

export function assertForkIdentity(
  repo: HistoryStore & Partial<Pick<CommandStore, "accountPool" | "executorBindings">>,
  executors: Inventory,
  info: ExecutorInfo | null,
  source: Agent,
  target: Agent,
  cutoff: string | null,
  native: boolean,
  visible?: (sourceId: string) => boolean,
) {
  if (!info || source.accountTransfer) blocked();
  const preview = previewTarget(targetStore(repo), info, target, Date.now());
  const account = destination(repo, executors, target, preview);
  const accounts = sources(repo, executors, source, native ? null : cutoff, visible);
  if (needsConsent(accounts, account)) blocked();
  const nativeRef = source.nativeRef ?? source.pendingNativeFork?.sourceNativeRef;
  if (
    native &&
    (preview.poolId !== (source.poolLease?.poolId ?? null) || preview.memberId !== (source.poolLease?.memberId ?? null))
  )
    blocked();
  if (native && (nativeRef?.executor !== target.executor || source.accountHistory?.subject !== account.subject))
    blocked();
  return digest([targetStamp(target, preview), accounts, cutoff, nativeRef, source.accountHistory]);
}
