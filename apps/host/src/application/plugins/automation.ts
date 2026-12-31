import { randomUUID } from "node:crypto";
import {
  acceptsPluginValue,
  PluginAutomation,
  type PluginAutomationRequest,
  PluginAutomationReview,
  type PluginCommand,
  PluginTurnHook,
  type PluginTurnHookRequest,
  PluginTurnHookReview,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import { digestOf } from "./build.ts";
import { canAutomate, type PluginCatalogService, type PluginPackage, pluginAction } from "./catalog.ts";
import { type PluginActor, type PluginContext, reject } from "./context.ts";
import type { PluginRecord } from "./ports.ts";
import type { PluginRuns } from "./runs.ts";
import { agentScope, localTurn, turnHookTarget } from "./turn-hooks.ts";

type Request = PluginAutomationRequest | PluginTurnHookRequest;
type Review = PluginAutomationReview | PluginTurnHookReview;
type Subscription = PluginAutomation | PluginTurnHook;
type Decision = { review: Review; scope: string; issuedAt: number; stamp?: string };
export type AutomationBinding = { value: Subscription; scope: string };
type Kind = "automation" | "turnHook";
function key(value: Request): [Kind, string] {
  return "scheduleId" in value ? ["automation", value.scheduleId] : ["turnHook", value.agentId];
}
type Lease = {
  workspace: string;
  id: string;
  stamp: string;
  afterTurn: number;
  hookId?: string;
  installationId: string;
  expiresAt: number;
};
const owner = "local-operator";

// Authority is intentionally shorter lived than the record. A restored database
// can explain why a trigger is paused, but cannot turn old consent into new work.
export class PluginAutomations {
  #epoch = randomUUID();
  #observedAt = 0;
  readonly #reviews = new Map<string, Decision>();
  readonly #hooks = new Map<string, Lease>();
  readonly #ctx: PluginContext;
  readonly #catalog: PluginCatalogService;
  readonly #runs: PluginRuns;
  readonly #unwatch?: () => void;
  constructor(ctx: PluginContext, catalog: PluginCatalogService, runs: PluginRuns) {
    this.#ctx = ctx;
    this.#catalog = catalog;
    this.#runs = runs;
    if (ctx.options.isolateTurnHook)
      this.#unwatch = ctx.repo.subscribe((event) => {
        if (!this.#hooks.size && !this.#reviews.size) return;
        if (event.type === "agent.upserted") {
          const { agent } = event;
          const lease = this.#hooks.get(agent.id);
          if (lease && agentScope(agent) !== lease.stamp) this.#forget(agent.id, lease);
          for (const [handle, entry] of this.#reviews) {
            if ("agentId" in entry.review && entry.review.agentId === agent.id && entry.stamp !== agentScope(agent))
              this.#reviews.delete(handle);
          }
        } else if (event.type === "library.upserted" || event.type === "library.removed") {
          const id = event.type === "library.removed" ? event.entryId : event.entry.id;
          for (const [agent, lease] of this.#hooks) if (lease.hookId === id) this.#forget(agent, lease);
          for (const [handle, entry] of this.#reviews)
            if ("hookId" in entry.review && entry.review.hookId === id) this.#reviews.delete(handle);
        } else if (event.type === "workspace.deleted") {
          this.retireHooks(event.workspaceId);
        }
      });
  }
  activeResources() {
    return { turnHooks: this.#hooks.size, automationReviews: this.#reviews.size };
  }
  close() {
    this.#unwatch?.();
    this.#hooks.clear();
    this.#reviews.clear();
  }
  // A deleted workspace retires just its own resources. A new plugin
  // generation or a safety change invalidates authority across workspaces.
  retireHooks(workspace?: string, installation?: string) {
    const matches = (scope: string, id: string) =>
      (workspace === undefined || workspace === scope) && (installation === undefined || installation === id);
    for (const [agent, lease] of this.#hooks)
      if (matches(lease.workspace, lease.installationId)) this.#hooks.delete(agent);
    for (const [handle, { review }] of this.#reviews)
      if (matches(review.workspaceId, review.installationId)) this.#reviews.delete(handle);
  }
  #forget(agent: string, lease: Lease) {
    this.#hooks.delete(agent);
    // Subscribers run while the Host publishes a committed batch. Revoke
    // synchronously, then cancel jobs outside that notification loop.
    queueMicrotask(() =>
      this.#ctx.options.isolateTurnHook?.(() =>
        this.#ctx.repo.write(() => {
          this.#runs.cancelAutomation(lease.workspace, lease.id);
          this.#notify(lease.workspace, lease.installationId);
        }),
      ),
    );
  }
  #now() {
    const now = this.#ctx.now();
    if (now < this.#observedAt) {
      // Once time has passed an expiry, a wall clock correction must not
      // reactivate a decision or allow an older occurrence to be charged.
      this.#epoch = randomUUID();
      this.#reviews.clear();
      this.#hooks.clear();
    }
    this.#observedAt = now;
    return now;
  }
  #operator(id: string, workspace: string) {
    const actor = this.#ctx.actor(id, workspace, "approve");
    if (actor.id !== owner) reject("permission_denied");
    return actor;
  }
  #read(record: PluginRecord | null): AutomationBinding | null {
    if (!record) return null;
    const data = record.data as AutomationBinding | null;
    const value = (record.kind === "turnHook" ? PluginTurnHook : PluginAutomation).safeParse(data?.value).data;
    if (
      record.owner !== owner ||
      !data ||
      !value ||
      value.workspaceId !== record.workspace ||
      key(value)[1] !== record.id ||
      typeof data.scope !== "string"
    )
      reject("state_conflict");
    return { value, scope: data.scope };
  }
  #get(workspace: string, kind: Kind, id: string) {
    return this.#read(this.#ctx.repo.plugins.record(workspace, kind, id));
  }
  #save(data: AutomationBinding) {
    const [kind, id] = key(data.value);
    this.#ctx.repo.plugins.saveRecord({ workspace: data.value.workspaceId, kind, id, owner, data });
  }
  // Approval and revocation change local management state, not the global
  // generation. Use the current installation even for a paused old binding.
  #notify(workspace: string, installationId: string, commandId?: string) {
    const actor = this.#ctx.options.resolve(owner, workspace);
    if (!actor) return;
    const item = this.#catalog.find(actor, workspace, installationId)?.installation;
    if (!item || item.status === "removed") return;
    this.#ctx.notify(
      owner,
      {
        type: "plugin.installation.changed",
        workspaceId: workspace,
        resourceId: installationId,
        revision: item.generation,
        status: item.status,
        ...(commandId ? { commandId } : {}),
      },
      false,
    );
  }
  #target(workspace: string, request: Request, expiresAt: number) {
    const actor = this.#operator(owner, workspace);
    const { installationId, actionId, input, maxRuns, hours } = request;
    const pkg = this.#catalog.lookup(actor, workspace, installationId);
    const item = pkg.installation;
    const { ws, safety } = this.#catalog.automationScope(actor, pkg);
    const action = pluginAction(pkg, actionId);
    if (!canAutomate(pkg, action) || !acceptsPluginValue(action.input, input)) reject("permission_denied");
    const common = {
      workspaceId: workspace,
      installationId,
      actionId,
      input,
      maxRuns,
      hours,
      expiresAt,
      title: item.title,
      origin: item.origin,
      entry: pkg.script ? ("script" as const) : ("builtin" as const),
      generation: item.generation,
      digest: item.digest,
      lifetime: "host-session" as const,
      capability: "workspace.changes.read" as const,
    };
    const root = [
      this.#epoch,
      this.#ctx.options.hostId,
      this.#ctx.options.dataEpoch,
      actor.session,
      ws.projectId,
      ws.path,
      safety.revision,
    ];
    if ("agentId" in request) {
      if (!this.#ctx.options.isolateTurnHook) reject("permission_denied");
      const { target: hook, stamp, library } = turnHookTarget(this.#ctx, workspace, request);
      const target = { ...common, ...hook };
      return { actor, target, scope: digestOf(JSON.stringify([...root, stamp, library, target])), pkg, stamp };
    }
    const { scheduleId } = request;
    const record = this.#ctx.options.scheduling?.schedule(scheduleId);
    const plan = record?.schedule;
    if (!plan || plan.workspaceId !== workspace || plan.target.kind === "companion_trigger" || plan.deletedAt !== null)
      reject("not_found");
    if (!plan.enabled || !plan.executionAuthorized || !record?.executionGrantId) reject("permission_denied");
    const target = {
      ...common,
      scheduleId,
      trigger: "automatic-success" as const,
      scheduleRevision: plan.revision,
      scheduleTitle: plan.title,
      timeZone: plan.timeZone,
      cadence: plan.cadence,
      missedPolicy: plan.missedPolicy,
    };
    return {
      actor,
      target,
      scope: digestOf(JSON.stringify([...root, record.executionGrantId, plan.target, target])),
      pkg,
      grant: record.executionGrantId,
    };
  }
  review(id: string, workspace: string, request: Request) {
    this.#operator(id, workspace);
    const now = this.#now();
    const { scope, target, stamp } = this.#target(workspace, request, now + request.hours * 3600000);
    const replacing = this.#get(workspace, ...key(request))?.value.authorizationId ?? null;
    for (const [name, entry] of this.#reviews)
      if (entry.issuedAt > now || entry.review.confirmBefore <= now) this.#reviews.delete(name);
    for (const [agent, lease] of this.#hooks) if (lease.expiresAt <= now) this.#forget(agent, lease);
    if (this.#reviews.size >= 64) reject("quota_exceeded");
    const handle = newId("agentId" in request ? "phook" : "pplan");
    const confirmBefore = now + 120000;
    const requestDigest = digestOf(JSON.stringify([scope, replacing, handle, confirmBefore]));
    const review = ("agentId" in target ? PluginTurnHookReview : PluginAutomationReview).parse({
      ...target,
      replacing,
      handle,
      confirmBefore,
      requestDigest,
    });
    this.#reviews.set(handle, { review, scope, issuedAt: now, ...(stamp ? { stamp } : {}) });
    return structuredClone(review);
  }
  approve(id: string, cmd: Extract<PluginCommand, { type: "plugin.automation.approve" | "plugin.hook.approve" }>) {
    const workspace = cmd.workspaceId;
    this.#operator(id, workspace);
    const now = this.#now();
    const entry = this.#reviews.get(cmd.handle);
    if (
      !entry ||
      entry.issuedAt > now ||
      entry.review.confirmBefore <= now ||
      entry.review.requestDigest !== cmd.requestDigest ||
      entry.review.workspaceId !== workspace ||
      (cmd.type === "plugin.hook.approve") !== "agentId" in entry.review
    )
      reject("consent_expired");
    const { review } = entry;
    const { scope, target, stamp } = this.#target(workspace, review, review.expiresAt);
    const [kind, ref] = key(review);
    const previous = this.#get(workspace, kind, ref);
    if (scope !== entry.scope || (previous?.value.authorizationId ?? null) !== review.replacing)
      reject("scope_changed");
    if (!previous && this.#ctx.repo.plugins.usage(workspace, kind, owner).count >= 64) reject("quota_exceeded");
    if (previous) this.#runs.cancelAutomation(workspace, previous.value.authorizationId);
    const authorizationId = newId("pauto");
    const value = ("agentId" in target ? PluginTurnHook : PluginAutomation).parse({
      ...target,
      authorizationId,
      approvedAt: now,
      remaining: target.maxRuns,
      status: "armed",
      last: null,
    });
    this.#save({ scope, value });
    this.#notify(workspace, value.installationId, cmd.commandId);
    if (previous && previous.value.installationId !== value.installationId)
      this.#notify(workspace, previous.value.installationId, cmd.commandId);
    // Capture the admission watermark inside the approval transaction.
    const afterTurn = kind === "turnHook" ? (this.#ctx.repo.latestTurn(ref)?.index ?? 0) : 0;
    this.#ctx.repo.afterCommit(() => {
      if (value.trigger === "turn-end" && stamp) {
        this.#hooks.set(value.agentId, {
          workspace,
          id: authorizationId,
          stamp,
          afterTurn,
          ...(value.hookId ? { hookId: value.hookId } : {}),
          installationId: value.installationId,
          expiresAt: value.expiresAt,
        });
      }
      for (const [name, pending] of this.#reviews) {
        const [entryKind, entryRef] = key(pending.review);
        if (pending.review.workspaceId === workspace && kind === entryKind && ref === entryRef)
          this.#reviews.delete(name);
      }
    });
    return { authorizationId };
  }
  #check(binding: AutomationBinding) {
    const { value, scope } = binding;
    const now = this.#now();
    if (
      value.approvedAt > now ||
      value.expiresAt <= now ||
      (value.trigger === "automatic-success" && value.last && value.last.scheduledAt > now)
    )
      reject("consent_expired");
    if (value.trigger === "turn-end" && this.#hooks.get(value.agentId)?.id !== value.authorizationId)
      reject("scope_changed");
    const live = this.#target(value.workspaceId, value, value.expiresAt);
    if (live.scope !== scope) reject("scope_changed");
    return live;
  }
  #active(binding: AutomationBinding) {
    try {
      return this.#check(binding);
    } catch (error) {
      // Paused or expired subscriptions are normal. Unexpected storage
      // failures still go to the Host's isolated task diagnostics.
      if (error instanceof CommandError) return null;
      throw error;
    }
  }
  list(id: string, workspace: string, kind: Kind = "automation") {
    this.#operator(id, workspace);
    return this.#ctx.repo.plugins.records(kind, workspace).map((row) => {
      const binding = this.#read(row);
      if (!binding) reject("state_conflict");
      const { value } = binding;
      const status: Subscription["status"] =
        value.expiresAt <= this.#now()
          ? "expired"
          : !this.#active(binding)
            ? "paused"
            : value.remaining > 0
              ? "armed"
              : "spent";
      return { ...value, status };
    });
  }
  revoke(id: string, cmd: Extract<PluginCommand, { type: "plugin.automation.revoke" | "plugin.hook.revoke" }>) {
    const { workspaceId: workspace, authorizationId } = cmd;
    const kind = cmd.type === "plugin.hook.revoke" ? "turnHook" : "automation";
    this.#operator(id, workspace);
    for (const record of this.#ctx.repo.plugins.records(kind, workspace)) {
      const value = this.#read(record)?.value;
      if (!value || value.authorizationId !== authorizationId) continue;
      this.#runs.cancelAutomation(workspace, authorizationId);
      this.#ctx.repo.plugins.eraseRecord(workspace, kind, record.id);
      this.#notify(workspace, value.installationId, cmd.commandId);
      if (kind === "turnHook") this.#ctx.repo.afterCommit(() => this.#hooks.delete(record.id));
      return { authorizationId };
    }
    reject("not_found");
  }
  changed(workspace: string, scheduleId: string) {
    const entry = this.#get(workspace, "automation", scheduleId);
    if (!entry) return;
    const plan = this.#ctx.options.scheduling?.schedule(scheduleId)?.schedule;
    this.#ctx.repo.write(() => {
      this.#runs.cancelAutomation(workspace, entry.value.authorizationId);
      if (!plan || plan.deletedAt !== null) this.#ctx.repo.plugins.eraseRecord(workspace, "automation", scheduleId);
      this.#notify(workspace, entry.value.installationId);
    });
  }
  /** Called after a committed success only. Never trust event payloads or
   * permit plugin errors to roll back the original scheduled turn. */
  completed(workRunId: string) {
    const record = this.#ctx.options.scheduling?.run(workRunId);
    if (!record) return;
    const { workspaceId: workspace, scheduleId, scheduledAt, trigger, status, scheduleRevision } = record.run;
    if (!workspace || !scheduleId || scheduledAt === null || trigger !== "automatic" || status !== "completed") return;
    if (!this.#ctx.repo.plugins.record(workspace, "automation", scheduleId)) return;
    this.#ctx.repo.write(() => {
      const binding = this.#get(workspace, "automation", scheduleId);
      if (!binding) return;
      const { value } = binding;
      if (
        value.trigger !== "automatic-success" ||
        value.remaining <= 0 ||
        value.scheduleRevision !== scheduleRevision ||
        scheduledAt <= value.approvedAt ||
        scheduledAt > this.#now() ||
        (value.last && value.last.scheduledAt >= scheduledAt)
      )
        return;
      const live = this.#active(binding);
      if (!live) return;
      if (live.grant !== record.executionGrantId) return;
      const runId = this.#dispatch(live, value);
      this.#save({
        ...binding,
        value: { ...value, remaining: value.remaining - 1, last: { workRunId, runId, scheduledAt } },
      });
    });
  }

  turnEnded(agentId: string, turnId: string) {
    const lease = this.#hooks.get(agentId);
    if (!lease) return;
    const { workspace } = lease;
    if (lease.expiresAt <= this.#now()) {
      this.#forget(agentId, lease);
      return;
    }
    const turn = this.#ctx.repo.latestTurn(agentId);
    if (
      !turn ||
      turn.agentId !== agentId ||
      turn.id !== turnId ||
      turn.index <= lease.afterTurn ||
      !localTurn(this.#ctx, workspace, turn)
    )
      return;
    this.#ctx.repo.write(() => {
      const binding = this.#get(workspace, "turnHook", agentId);
      if (!binding) return;
      const { value } = binding;
      if (
        value.trigger !== "turn-end" ||
        value.remaining <= 0 ||
        value.authorizationId !== lease.id ||
        value.executor !== turn.executor ||
        value.approvedAt > turn.startedAt ||
        turn.endedAt === null ||
        turn.endedAt > this.#now() ||
        (value.last && value.last.turnIndex >= turn.index)
      )
        return;
      const live = this.#active(binding);
      if (!live) return;
      const runId = this.#dispatch(live, value);
      this.#save({
        ...binding,
        value: { ...value, remaining: value.remaining - 1, last: { turnId, runId, turnIndex: turn.index } },
      });
    });
  }

  #dispatch(live: { actor: PluginActor; pkg: PluginPackage }, value: Subscription) {
    const { actor, pkg } = live;
    const workspace = value.workspaceId;
    if (value.last) this.#runs.cancelAutomation(workspace, value.authorizationId);
    const { authorizationId, installationId, generation, actionId, input } = value;
    const { runId } = this.#runs.invoke(
      actor,
      pkg,
      {
        type: "plugin.invoke",
        commandId: newId("pdispatch"),
        workspaceId: workspace,
        installationId,
        generation,
        actionId,
        input,
        resourceRefs: [],
      },
      {
        automation: {
          authorizationId,
          expiresAt: value.expiresAt,
          check: () => {
            const current = this.#get(workspace, ...key(value));
            if (!current || current.value.authorizationId !== authorizationId || current.value.last?.runId !== runId)
              reject("scope_changed");
            this.#check(current);
          },
        },
      },
    );
    return runId;
  }
}
