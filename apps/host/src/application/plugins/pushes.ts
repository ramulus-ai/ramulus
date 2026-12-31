import {
  PluginPullTarget,
  PluginPushComparison,
  type PluginPushRequest,
  type PluginPushReview,
  type PluginPushState,
  type PluginRun,
} from "@ramulus/core";
import { checkCapability, type PluginBroker } from "./access.ts";
import { digestOf } from "./build.ts";
import { type PluginContext, reject } from "./context.ts";
import { type DraftConnector, matchAccount, matchBranch, type PullSession } from "./pulls.ts";

type Connector = DraftConnector & Required<Pick<DraftConnector, "comparePush" | "push" | "findPush">>;
export function supportsPush(port?: DraftConnector): port is Connector {
  return (
    typeof port?.comparePush === "function" && typeof port.push === "function" && typeof port.findPush === "function"
  );
}

export type PushApproval = {
  request: PluginPushRequest;
  comparison: PluginPushComparison;
  handle: string;
  requestDigest: string;
  expiresAt: number;
};
type Effect = {
  capability: "git.push";
  status: "applying" | "declined" | "unknown" | "confirmed";
  dispatched: boolean;
  runId: string;
  installationId: string;
  generation: number;
  commandId: string;
  requestDigest: string;
  repositoryId: number;
  userId: number;
  headSha: string;
};

// The destination is exclusive even when a different base, local commit,
// installation or account is selected. No branch, diff or credentials persist.
const key = (r: PluginPushRequest) => digestOf(JSON.stringify(["github-push-v1", r.repo.toLowerCase(), r.head]));

export class GitPushes {
  readonly #ctx: PluginContext;
  readonly #broker: PluginBroker;
  constructor(ctx: PluginContext, broker: PluginBroker) {
    this.#ctx = ctx;
    this.#broker = broker;
  }
  #connector() {
    const port = this.#ctx.options.pulls;
    if (!supportsPush(port)) reject("isolation_unavailable");
    return port;
  }
  #prior(workspace: string, request: PluginPushRequest) {
    const row = this.#ctx.repo.plugins.record(workspace, "effect", key(request));
    const data = row?.data as Effect | undefined;
    if (row && (row.owner !== "*" || data?.capability !== "git.push")) reject("scope_changed");
    return data;
  }
  #save(workspace: string, id: string, data: Effect) {
    this.#ctx.repo.plugins.saveRecord({ workspace, kind: "effect", owner: "*", id, data });
  }
  #intent(session: PullSession, request: PluginPushRequest, comparison: PluginPushComparison) {
    return {
      capability: "git.push" as const,
      purpose: session.run.actionId,
      resource: request.repo,
      version: digestOf(JSON.stringify(comparison)),
      recipient: `https://github.com/${request.repo}.git`,
      account: `${request.accountId}.${comparison.userId}`,
      payloadDigest: digestOf(JSON.stringify([request, comparison.packDigest])),
      dataClass: "workspace" as const,
    };
  }
  async target(session: PullSession, cancel: AbortSignal) {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(5000)]);
    signal.throwIfAborted();
    checkCapability(session.access(), "git.push");
    const target = PluginPullTarget.safeParse(await this.#connector().target(session.run.workspaceId, signal)).data;
    if (!target) reject("scope_changed");
    signal.throwIfAborted();
    checkCapability(session.access(), "git.push");
    return target;
  }
  async #compare(workspace: string, request: PluginPushRequest, signal: AbortSignal, check: () => void) {
    check();
    const comparison = PluginPushComparison.safeParse(
      await this.#connector().comparePush(workspace, request, signal, check),
    ).data;
    check();
    if (!comparison || !matchBranch(comparison, request) || comparison.base !== request.base) reject("scope_changed");
    return comparison;
  }
  async review(
    session: PullSession,
    request: PluginPushRequest,
    cancel: AbortSignal,
    remember: (approval: PushApproval) => void,
  ): Promise<PluginPushReview> {
    const { workspaceId } = session.run;
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(20000)]);
    const check = () => {
      signal.throwIfAborted();
      checkCapability(session.access(), "git.push");
    };
    const target = await this.target(session, signal);
    if (session.run.runId !== request.runId || !matchBranch(target, request) || !matchAccount(target.accounts, request))
      reject("scope_changed");
    const prior = this.#prior(workspaceId, request);
    if (prior && prior.status !== "declined") {
      if (prior.status === "applying") return { status: "unknown" };
      // A new local tip must never be used to verify an older dispatch.
      const found = await this.#connector().findPush(
        { ...request, headSha: prior.headSha },
        { repositoryId: prior.repositoryId, userId: prior.userId, head: request.head, headSha: prior.headSha },
        signal,
        check,
      );
      check();
      if (found !== true) return { status: "unknown" };
      this.#ctx.repo.write(() => {
        const live = this.#prior(workspaceId, request);
        if (live?.requestDigest !== prior.requestDigest || live.runId !== prior.runId) reject("scope_changed");
        if (live.status === "confirmed") return;
        if (live.status !== "unknown") reject("scope_changed");
        this.#save(workspaceId, key(request), { ...live, status: "confirmed" });
        this.#settle(workspaceId, live, "confirmed");
      });
      // Commit recovery of the old run first. The operator may now be
      // reviewing a different tip on that branch, which was never sent.
      if (request.headSha !== prior.headSha) reject("scope_changed");
      return { status: "existing" };
    }
    if (session.run.push?.status === "unknown") return { status: "unknown" };
    if (request.lookupOnly) return { status: "absent" };
    const comparison = await this.#compare(workspaceId, request, signal, check);
    const { handle, requestDigest, expires } = this.#broker.issue(
      session.access(),
      this.#intent(session, request, comparison),
      300000,
    );
    if (!requestDigest) reject("permission_denied");
    const binding = { handle, requestDigest, expiresAt: expires };
    remember({ ...binding, request, comparison });
    return { status: "review", ...comparison, ...binding };
  }
  reserve(session: PullSession, approval: PushApproval, commandId: string) {
    const { runId, workspaceId, installationId, generation } = session.run;
    const { request, comparison, requestDigest } = approval;
    checkCapability(session.access(), "git.push");
    const prior = this.#prior(workspaceId, request);
    if (
      request.runId !== runId ||
      request.lookupOnly ||
      (prior && prior.status !== "declined") ||
      this.#ctx.repo.plugins.hasOtherEffect(workspaceId, key(request))
    )
      reject("scope_changed");
    this.#save(workspaceId, key(request), {
      capability: "git.push",
      status: "applying",
      dispatched: false,
      runId,
      installationId,
      generation,
      commandId,
      requestDigest,
      repositoryId: comparison.repositoryId,
      userId: comparison.userId,
      headSha: comparison.headSha,
    });
  }
  async submit(session: PullSession, approval: PushApproval, signal: AbortSignal): Promise<PluginPushState> {
    const { request, comparison, handle, requestDigest } = approval;
    const { workspaceId, runId, installationId, generation } = session.run;
    let sent = false;
    const reserved = () => {
      const live = this.#prior(workspaceId, request);
      if (
        live?.status !== "applying" ||
        live.dispatched !== false ||
        live.runId !== runId ||
        live.installationId !== installationId ||
        live.generation !== generation ||
        live.requestDigest !== requestDigest
      )
        reject("scope_changed");
      return live;
    };
    const check = () => {
      signal.throwIfAborted();
      if (approval.expiresAt <= this.#ctx.now()) reject("consent_expired");
      const access = session.access();
      checkCapability(access, "git.push");
      reserved();
      return access;
    };
    try {
      check();
      const target = await this.target(session, signal);
      if (!matchBranch(target, request) || !matchAccount(target.accounts, request)) reject("scope_changed");
      this.#broker.decide(
        handle,
        requestDigest,
        { kind: "human", session: check().scope.session, authorized: true },
        true,
      );
      // The adapter rebuilds the comparison once for dispatch. Revalidate
      // those exact bytes at the write boundary without another remote read.
      await this.#connector().push(workspaceId, request, comparison, signal, check, (actual) => {
        const fresh = PluginPushComparison.parse(actual);
        if (JSON.stringify(fresh) !== JSON.stringify(comparison)) reject("scope_changed");
        this.#broker.consume(handle, check, this.#intent(session, request, comparison), () => {
          // Persist the point of no return before releasing the write.
          this.#ctx.repo.write(() => this.#save(workspaceId, key(request), { ...reserved(), dispatched: true }));
          sent = true;
        });
      });
      return { status: sent ? "confirmed" : "declined" };
    } catch {
      return { status: sent ? "unknown" : "declined" };
    }
  }
  #settle(workspace: string, effect: Effect, status: "confirmed" | "declined", recovering = false) {
    const saved = this.#ctx.repo.plugins.record(workspace, "run", effect.runId);
    const run = saved?.data as PluginRun | undefined;
    if (
      !saved ||
      !run ||
      saved.owner !== "local-operator" ||
      run.workspaceId !== workspace ||
      run.runId !== effect.runId ||
      run.installationId !== effect.installationId ||
      run.generation !== effect.generation ||
      (run.push?.status !== "unknown" && !(recovering && run.push?.status === "submitting"))
    )
      return;
    const { diagnostic: _old, ...metadata } = run;
    const data: PluginRun = {
      ...metadata,
      status: run.status === "cancelled" ? "cancelled" : "succeeded",
      push: { status },
    };
    this.#ctx.repo.plugins.saveRun({ ...saved, data }, this.#ctx.now());
    this.#ctx.notify(saved.owner, {
      workspaceId: workspace,
      resourceId: effect.runId,
      revision: 0,
      type: "plugin.run.changed",
      status: data.status,
    });
  }
  finish(workspace: string, approval: PushApproval, result: PluginPushState) {
    const previous = this.#prior(workspace, approval.request);
    if (
      previous?.status !== "applying" ||
      previous.requestDigest !== approval.requestDigest ||
      previous.runId !== approval.request.runId
    )
      return;
    const { status } = result;
    if (status !== "confirmed" && status !== "declined" && status !== "unknown") return;
    if (previous.dispatched !== (status !== "declined")) return;
    this.#save(workspace, key(approval.request), { ...previous, status });
    if (status !== "unknown") this.#settle(workspace, previous, status);
  }
  recover() {
    for (const row of this.#ctx.repo.plugins.pending("effect")) {
      const data = row.data as Effect;
      if (data.capability !== "git.push" || data.status !== "applying") continue;
      this.#ctx.repo.write(() => {
        const live = this.#ctx.repo.plugins.record(row.workspace, "effect", row.id)?.data as Effect | undefined;
        if (live?.status !== "applying" || live.requestDigest !== data.requestDigest) return;
        const unsent = live.dispatched === false;
        this.#save(row.workspace, row.id, { ...live, status: unsent ? "declined" : "unknown" });
        if (unsent) this.#settle(row.workspace, live, "declined", true);
      });
    }
  }
}
