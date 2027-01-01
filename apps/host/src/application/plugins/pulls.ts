import { randomUUID } from "node:crypto";
import {
  type PluginBranch,
  type PluginPullAccount,
  PluginPullComparison,
  type PluginPullRequest,
  type PluginPullReview,
  type PluginPullState,
  type PluginPullTarget,
  type PluginPushComparison,
  type PluginPushRequest,
  type PluginRun,
} from "@ramulus/core";
import { checkCapability, type PluginAccess, type PluginBroker } from "./access.ts";
import { digestOf } from "./build.ts";
import { type PluginContext, reject } from "./context.ts";

export interface DraftMatch {
  repositoryId: number;
  userId: number;
  marker: string;
  head: string;
  base: string;
  headSha: string;
  baseSha: string;
  contentDigest: string;
}
export interface DraftConnector {
  target(workspace: string, signal: AbortSignal): Promise<PluginPullTarget>;
  comparePush?(
    workspace: string,
    request: PluginPushRequest,
    signal: AbortSignal,
    check: () => void,
  ): Promise<PluginPushComparison>;
  push?(
    workspace: string,
    request: PluginPushRequest,
    comparison: PluginPushComparison,
    signal: AbortSignal,
    check: () => void,
    beforeSend: (actual: PluginPushComparison) => void,
  ): Promise<void>;
  findPush?(
    request: PluginPushRequest,
    match: Pick<DraftMatch, "repositoryId" | "userId" | "head" | "headSha">,
    signal: AbortSignal,
    check: () => void,
  ): Promise<boolean>;
  compare(
    workspace: string,
    request: PluginPullRequest,
    signal: AbortSignal,
    check: () => void,
  ): Promise<PluginPullComparison>;
  find(request: PluginPullRequest, match: DraftMatch, signal: AbortSignal, check: () => void): Promise<number | null>;
  create(
    request: PluginPullRequest,
    comparison: PluginPullComparison,
    signal: AbortSignal,
    beforeSend: () => void,
  ): Promise<number>;
}
export type PullApproval = {
  request: PluginPullRequest;
  comparison: PluginPullComparison;
  handle: string;
  requestDigest: string;
  expiresAt: number;
  marker: string;
};
export type PullSession = { run: PluginRun; access: () => PluginAccess };
type Effect = {
  status: "applying" | "created" | "unknown" | "declined";
  /** Only an explicit false proves that no write could have left the Host. */
  dispatched?: boolean;
  capability: "git.pr.draft";
  marker: string;
  runId: string;
  commandId: string;
  requestDigest: string;
  installationId: string;
  generation: number;
  createdAt: number;
  repositoryId: number;
  userId: number;
  headSha: string;
  baseSha: string;
  contentDigest: string;
  number?: number;
};
const link = (repo: string, number: number) => `https://github.com/${repo}/pull/${number}`;
// Cross-version, cross-installation exclusion for one PR target. No branch,
// source, title, body or access token is written into the effect journal.
const effectId = (r: PluginPullRequest) =>
  digestOf(JSON.stringify(["github-draft-v1", r.repo.toLowerCase(), r.head, r.base]));
export function matchBranch(
  target: PluginBranch,
  request: Pick<PluginPullRequest, "repo" | "head" | "headSha" | "base">,
) {
  return (
    target.repo === request.repo &&
    target.head === request.head &&
    target.headSha === request.headSha &&
    request.base !== target.head
  );
}
export function matchAccount(list: PluginPullAccount[], request: Pick<PluginPullRequest, "accountId" | "revision">) {
  return list.some((a) => a.id === request.accountId && a.revision === request.revision);
}

export class DraftPulls {
  readonly #ctx: PluginContext;
  readonly #broker: PluginBroker;
  constructor(ctx: PluginContext, broker: PluginBroker) {
    this.#ctx = ctx;
    this.#broker = broker;
  }
  #connector() {
    const port = this.#ctx.options.pulls;
    if (!port) reject("isolation_unavailable");
    return port;
  }
  #intent(session: PullSession, request: PluginPullRequest, comparison: PluginPullComparison) {
    return {
      capability: "git.pr.draft" as const,
      purpose: session.run.actionId,
      resource: request.repo,
      version: digestOf(JSON.stringify(comparison)),
      recipient: `https://api.github.com/repos/${request.repo}/pulls`,
      account: `${request.accountId}.${comparison.userId}`,
      payloadDigest: digestOf(JSON.stringify(request)),
      dataClass: "workspace" as const,
    };
  }
  #prior(workspace: string, request: PluginPullRequest) {
    const item = this.#ctx.repo.plugins.record(workspace, "effect", effectId(request));
    const data = item?.data as Effect | undefined;
    if (data && data.capability !== "git.pr.draft") reject("scope_changed");
    return data;
  }
  async target(session: PullSession, signal: AbortSignal) {
    checkCapability(session.access(), "git.pr.draft");
    const target = await this.#connector().target(
      session.run.workspaceId,
      AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    );
    signal.throwIfAborted();
    checkCapability(session.access(), "git.pr.draft");
    return target;
  }
  async review(
    session: PullSession,
    input: PluginPullRequest,
    cancel: AbortSignal,
    remember: (approval: PullApproval) => void,
  ): Promise<PluginPullReview> {
    const { workspaceId } = session.run;
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(20000)]);
    const connector = this.#connector();
    const check = () => {
      signal.throwIfAborted();
      checkCapability(session.access(), "git.pr.draft");
    };
    const target = await this.target(session, signal);
    if (!matchBranch(target, input) || !matchAccount(target.accounts, input)) reject("scope_changed");
    const prior = this.#prior(workspaceId, input);
    if (prior && prior.status !== "declined") {
      // Never dispatch a second POST, including after a restart or lost receipt.
      if (prior.status === "applying") return { status: "unknown" };
      const number = await connector.find(
        input,
        {
          repositoryId: prior.repositoryId,
          userId: prior.userId,
          marker: prior.marker,
          headSha: prior.headSha,
          baseSha: prior.baseSha,
          contentDigest: prior.contentDigest,
          head: input.head,
          base: input.base,
        },
        signal,
        check,
      );
      check();
      if (!number || (prior.number !== undefined && number !== prior.number)) return { status: "unknown" };
      if (prior.status === "unknown") {
        this.#ctx.repo.write(() => {
          const live = this.#prior(workspaceId, input);
          if (live?.marker !== prior.marker) reject("scope_changed");
          if (live.status === "created" && live.number === number) return;
          if (live.status !== "unknown") reject("scope_changed");
          this.#save(workspaceId, effectId(input), { ...prior, status: "created", number });
          this.#settle(workspaceId, prior, { status: "confirmed", number });
        });
      }
      return { status: "existing", url: link(input.repo, number) };
    }
    if (session.run.pull?.status === "unknown") return { status: "unknown" };
    if (input.lookupOnly) return { status: "absent" };
    const marker = randomUUID();
    const request = { ...input, body: `${input.body}\n\n<!-- ramulus-draft:${marker} -->` };
    const comparison = PluginPullComparison.parse(await connector.compare(workspaceId, request, signal, check));
    check();
    if (!matchBranch(comparison, request) || comparison.base !== request.base) reject("scope_changed");
    const { handle, requestDigest, expires } = this.#broker.issue(
      session.access(),
      this.#intent(session, request, comparison),
      300000,
    );
    if (!requestDigest) reject("permission_denied");
    const binding = { handle, requestDigest, expiresAt: expires };
    remember({ ...binding, request, comparison, marker });
    return { status: "review", ...comparison, ...binding, title: request.title, body: request.body };
  }
  #save(workspace: string, id: string, data: Effect) {
    this.#ctx.repo.plugins.saveRecord({ workspace, kind: "effect", owner: "*", id, data });
  }
  #settle(
    workspaceId: string,
    effect: Effect,
    pull: { status: "declined" } | { status: "confirmed"; number: number },
    recovering = false,
  ) {
    const saved = this.#ctx.repo.plugins.record(workspaceId, "run", effect.runId);
    const previous = saved?.data as PluginRun | undefined;
    if (
      !saved ||
      !previous ||
      previous.runId !== effect.runId ||
      previous.workspaceId !== workspaceId ||
      previous.installationId !== effect.installationId ||
      previous.generation !== effect.generation ||
      (previous.pull?.status !== "unknown" && !(recovering && previous.pull?.status === "submitting"))
    )
      return;
    const { diagnostic: _old, ...metadata } = previous;
    const data: PluginRun = {
      ...metadata,
      status: previous.status === "cancelled" ? "cancelled" : "succeeded",
      pull,
    };
    this.#ctx.repo.plugins.saveRun({ ...saved, data }, this.#ctx.now());
    this.#ctx.notify(saved.owner, {
      workspaceId,
      resourceId: effect.runId,
      revision: 0,
      status: data.status,
      type: "plugin.run.changed",
    });
  }
  reserve(session: PullSession, approval: PullApproval, commandId: string) {
    const { runId, workspaceId, installationId, generation } = session.run;
    const { request, marker, comparison, requestDigest } = approval;
    checkCapability(session.access(), "git.pr.draft");
    const prior = this.#prior(workspaceId, request);
    if (prior && prior.status !== "declined") reject("scope_changed");
    // A second checked-out copy must not race a request or re-send one whose
    // outcome is unknown. Do not expose a different Workspace's receipt.
    if (this.#ctx.repo.plugins.hasOtherEffect(workspaceId, effectId(request))) reject("scope_changed");
    const record: Effect = {
      status: "applying",
      dispatched: false,
      capability: "git.pr.draft",
      runId,
      installationId,
      generation,
      marker,
      requestDigest,
      commandId,
      repositoryId: comparison.repositoryId,
      userId: comparison.userId,
      headSha: comparison.headSha,
      baseSha: comparison.baseSha,
      contentDigest: digestOf(JSON.stringify([request.title, request.body])),
      createdAt: this.#ctx.now(),
    };
    this.#save(workspaceId, effectId(request), record);
  }
  async submit(session: PullSession, approval: PullApproval, signal: AbortSignal): Promise<PluginPullState> {
    const { request, comparison, handle, requestDigest } = approval;
    const { workspaceId, runId, installationId, generation } = session.run;
    let sent = false;
    const reserved = () => {
      const prior = this.#prior(workspaceId, request);
      if (
        prior?.status !== "applying" ||
        prior.dispatched !== false ||
        prior.marker !== approval.marker ||
        prior.requestDigest !== requestDigest ||
        prior.runId !== runId ||
        prior.installationId !== installationId ||
        prior.generation !== generation
      )
        reject("scope_changed");
      return prior;
    };
    const check = () => {
      signal.throwIfAborted();
      const live = session.access();
      checkCapability(live, "git.pr.draft");
      if (approval.expiresAt <= this.#ctx.now()) reject("scope_changed");
      reserved();
      return live;
    };
    try {
      const connector = this.#connector();
      const fresh = PluginPullComparison.parse(await connector.compare(workspaceId, request, signal, check));
      if (JSON.stringify(fresh) !== JSON.stringify(comparison)) reject("scope_changed");
      const access = check();
      this.#broker.decide(
        handle,
        requestDigest,
        { kind: "human", session: access.scope.session, authorized: true },
        true,
      );
      const number = await connector.create(request, comparison, signal, () => {
        this.#broker.consume(handle, check, this.#intent(session, request, comparison), () => {
          // Persist before releasing the authenticated POST. A crash from
          // here on may leave a remote object even with no response.
          this.#ctx.repo.write(() => this.#save(workspaceId, effectId(request), { ...reserved(), dispatched: true }));
          sent = true;
        });
      });
      if (!sent || !Number.isSafeInteger(number) || number <= 0) reject("scope_changed");
      return { status: "created", url: link(request.repo, number) };
    } catch {
      return { status: sent ? "unknown" : "declined" };
    }
  }
  finish(workspace: string, approval: PullApproval, result: PluginPullState) {
    const previous = this.#prior(workspace, approval.request);
    if (
      previous?.marker !== approval.marker ||
      previous.status !== "applying" ||
      previous.requestDigest !== approval.requestDigest ||
      (result.status === "declined" && previous.dispatched !== false)
    )
      return;
    // A cancellation may have closed the live view while the reply was in
    // flight. Keep that cancellation and settle only the external outcome.
    if (result.status === "created") {
      const number = Number(result.url.split("/").pop());
      this.#save(workspace, effectId(approval.request), {
        ...previous,
        status: "created",
        number,
      });
      this.#settle(workspace, previous, { status: "confirmed", number });
    } else {
      this.#save(workspace, effectId(approval.request), {
        ...previous,
        status: result.status === "declined" ? "declined" : "unknown",
      });
      if (result.status === "declined") this.#settle(workspace, previous, { status: "declined" });
    }
  }
  recover() {
    for (const item of this.#ctx.repo.plugins.pending("effect")) {
      const data = item.data as Effect;
      if (data.capability !== "git.pr.draft" || data.status !== "applying") continue;
      this.#ctx.repo.write(() => {
        const live = this.#ctx.repo.plugins.record(item.workspace, "effect", item.id)?.data as Effect | undefined;
        if (live?.status !== "applying" || live.marker !== data.marker) return;
        const unsent = live.dispatched === false;
        this.#save(item.workspace, item.id, { ...live, status: unsent ? "declined" : "unknown" });
        if (unsent) this.#settle(item.workspace, live, { status: "declined" }, true);
      });
    }
  }
}
