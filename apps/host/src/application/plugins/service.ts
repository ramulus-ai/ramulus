import { createHash } from "node:crypto";
import {
  type PluginActivity,
  type PluginAgentTool,
  type PluginAgentTools,
  type PluginCommand,
  type PluginDraft,
  type PluginSelectionRequest,
  type Receipt,
  storeRankingRun,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { setToolAccess, toolAccess } from "./agent-tools.ts";
import { PluginAutomations } from "./automation.ts";
import { buildHistory } from "./build-history.ts";
import { type ActionAvailability, PluginCatalogService, type PluginPackage, pluginAction } from "./catalog.ts";
import { PluginContext, type PluginOptions, pluginDevice, reject } from "./context.ts";
import { PluginDrafts } from "./drafts.ts";
import { PluginRuns } from "./runs.ts";
import { PersonalSync } from "./sync.ts";
import { setSystemTrust, systemAccess } from "./system-trust.ts";
import { PluginWorkspaceBatches } from "./workspace-batches.ts";

export function pluginAgentToolId(
  installationId: string,
  actionId: string,
  generation?: number,
  digest?: string,
): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([installationId, actionId]))
    .digest("hex")
    .slice(0, 24);
  const version =
    generation !== undefined && digest && /^[0-9a-f]{64}$/.test(digest) ? `-${generation}-${digest.slice(0, 12)}` : "";
  return `plugin-${hash}${version}`;
}

function pluginAgentCommandId(
  authority: string,
  workspace: string,
  tool: Pick<PluginAgentTool, "installationId" | "actionId" | "generation" | "digest">,
  requestId: string | number,
): string {
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        authority,
        workspace,
        tool.installationId,
        tool.actionId,
        tool.generation,
        tool.digest,
        String(requestId),
      ]),
    )
    .digest("hex");
  return `pmt-mcp-${hash.slice(0, 48)}`;
}

export class PluginService {
  readonly #ctx: PluginContext;
  readonly #catalog: PluginCatalogService;
  readonly automations: PluginAutomations;
  readonly #runs: PluginRuns;
  readonly #drafts: PluginDrafts;
  readonly sync: PersonalSync;
  readonly #workspaceBatches: PluginWorkspaceBatches;

  constructor(options: PluginOptions) {
    this.#ctx = new PluginContext(options);
    this.#catalog = new PluginCatalogService(this.#ctx, (next, change) => {
      const { workspaceId, installationId } = next.installation;
      if (options.trusted && change !== "system-update") {
        options.repo.plugins.eraseRecord(workspaceId, "hostTrust", installationId);
        options.repo.afterCommit(() => options.trusted?.retire(workspaceId, installationId));
      }
      if (change === "update" || change === "system-update") this.#runs.replace(next);
      else this.#runs.invalidate(workspaceId, installationId, change === "withdraw" ? "all" : "installed");
      this.#ctx.repo.afterCommit(() => this.automations.retireHooks(workspaceId, installationId));
    });
    this.#runs = new PluginRuns(this.#ctx, this.#catalog);
    this.#workspaceBatches = new PluginWorkspaceBatches(this.#ctx);
    this.automations = new PluginAutomations(this.#ctx, this.#catalog, this.#runs);
    this.#drafts = new PluginDrafts(this.#ctx, this.#runs, this.#catalog);
    this.sync = new PersonalSync(this.#ctx, this.#drafts);
  }

  /** A queued correction or a new native turn must not acquire the
   * handles from the previous caller by replaying its command ID. */
  agentReceiptAuthority(actorId: string, workspace: string) {
    const actor = this.#ctx.options.resolve(actorId, workspace);
    if (!actor || actor.kind !== "agent" || !actor.session || actor.id !== actorId) return null;
    const key = createHash("sha256")
      .update(JSON.stringify([actor.id, actor.session, actor.readOnly, pluginDevice(actor), actor.channel, workspace]))
      .digest("hex");
    return `plugin-agent:${workspace}:${key}`;
  }
  acceptsAgentReceipt(actorId: string, binding: string) {
    if (!binding.startsWith("plugin-agent:")) return false;
    const workspace = binding.slice("plugin-agent:".length, binding.lastIndexOf(":"));
    return !!workspace && binding === this.agentReceiptAuthority(actorId, workspace);
  }

  // Early preview Hosts bound every command to the Agent ID alone. They did
  // not store the command type or the initiating session. The original operator
  // can still recover these receipts. Never turn old IDs into a fresh grant.
  isLegacyPluginResult(result: Record<string, string> | null) {
    return !!(
      result?.draftId?.startsWith("pd-") ||
      result?.buildId?.startsWith("pb-") ||
      result?.proposalId?.startsWith("pp-") ||
      result?.handle?.startsWith("psel-") ||
      result?.viewLease?.startsWith("pview-") ||
      result?.runId?.startsWith("prun-") ||
      result?.operationId?.startsWith("pop-")
    );
  }

  restrictedAgent(actorId: string, workspace: string) {
    const actor = this.#ctx.options.resolve(actorId, workspace);
    return !actor || actor.kind !== "agent" || !!pluginDevice(actor);
  }

  recover() {
    this.#catalog.recover((workspace, id) => this.#drafts.checkArtifact(workspace, id));
    this.#runs.recover();
    this.#drafts.recover();
  }
  /** Host-local lifecycle checks. No user, resource or approval identifiers leave the service. */
  activeResources() {
    return {
      subscriptions: this.#ctx.subscriptions,
      ...this.automations.activeResources(),
      ...this.#runs.activeResources(),
      ...this.#drafts.activeResources(),
    };
  }

  close() {
    this.sync.close();
    this.automations.close();
    this.#ctx.options.trusted?.close();
    this.#ctx.close();
    this.#drafts.close();
    this.#runs.close();
    this.#workspaceBatches.close();
  }

  support() {
    return this.#catalog.support();
  }

  /**
   * Project the currently visible Agent actions into stable tool descriptors.
   * This is discovery only. Every invocation still goes through the normal
   * command route, which rechecks identity, generation, digest and grants.
   */
  agentTools(actorId: string, workspace: string): PluginAgentTools {
    const actor = this.#ctx.actor(actorId, workspace, "builtin");
    // Paired devices can browse the safe builtin catalog, but must not learn
    // private installation metadata through an Agent-oriented projection.
    if (actor.kind === "device") return [];
    const tools: PluginAgentTool[] = [];
    let cursor = "";
    for (let pageNo = 0; pageNo < 16; pageNo++) {
      const page = this.#catalog.list(actor, workspace, cursor, false);
      for (const item of page.items) {
        for (const actionId of item.actions) {
          let pkg: PluginPackage;
          try {
            pkg = this.#catalog.lookupAction(actor, workspace, item.installationId, actionId);
          } catch {
            continue;
          }
          const action = pluginAction(pkg, actionId);
          const entry = action.entries[0];
          if (!entry || ("service" in entry && entry.service) || !action.slots.includes("agent.action")) continue;
          const visible = this.#catalog.discover(actor, pkg);
          if (!visible?.actions.includes(actionId)) continue;
          const installation = pkg.installation;
          tools.push({
            // Installation and action IDs may both contain '-', so concatenating
            // the two fields is ambiguous. A short hash keeps the MCP/tool ID
            // bounded while the actual immutable references remain explicit below.
            id: pluginAgentToolId(installation.installationId, action.id, installation.generation, installation.digest),
            title: `${installation.title} · ${action.id}`,
            description: `Run the ${action.id} action from ${installation.title}.`,
            workspaceId: workspace,
            installationId: installation.installationId,
            actionId: action.id,
            generation: installation.generation,
            digest: installation.digest,
            entry: entry.kind,
            input: action.input,
            output: action.output,
            effects: action.effects,
            uses: action.uses,
            optionalUses: action.optionalUses,
            command: {
              type: "plugin.invoke",
              installationId: installation.installationId,
              actionId: action.id,
              generation: installation.generation,
            },
          });
          if (tools.length >= 256) return tools;
        }
      }
      if (!page.cursor) break;
      cursor = page.cursor;
    }
    return tools;
  }

  /** Invoke a discovered Agent action through the same Host-owned run path used
   * by the command API. This adapter is intentionally small so MCP/native
   * callers cannot bypass generation, subject, capability or source checks. */
  async invokeAgentTool(
    actorId: string,
    workspace: string,
    toolId: string,
    input: unknown,
    signal?: AbortSignal,
    requestId?: string | number | null,
  ): Promise<Record<string, unknown>> {
    const tool = this.agentTools(actorId, workspace).find((candidate) => candidate.id === toolId);
    if (!tool) reject("not_found");
    const authority = this.agentReceiptAuthority(actorId, workspace) ?? actorId;
    const command = {
      type: "plugin.invoke" as const,
      commandId:
        requestId === undefined || requestId === null
          ? newId("pmt")
          : pluginAgentCommandId(authority, workspace, tool, requestId),
      workspaceId: workspace,
      installationId: tool.installationId,
      generation: tool.generation,
      actionId: tool.actionId,
      input,
      resourceRefs: [],
    };
    const commandDigest = createHash("sha256").update(JSON.stringify(command)).digest("hex");
    const started = this.#ctx.repo.write(() => {
      const prior = this.#ctx.repo.receiptBinding(command.commandId);
      if (prior) {
        if (prior.authorityId !== authority || prior.digest !== commandDigest) reject("command_conflict");
        const receipt = this.#ctx.repo.receipt(command.commandId);
        if (receipt) return receipt.result;
        reject("command_conflict");
      }
      this.#ctx.repo.bindReceipt(command.commandId, authority, commandDigest);
      const result = this.apply(actorId, command);
      if (typeof result === "function") reject("outcome_unknown");
      const receipt: Receipt = {
        commandId: command.commandId,
        status: "accepted",
        result,
        error: null,
        at: this.#ctx.now(),
      };
      this.#ctx.repo.saveReceipt(receipt);
      return result;
    });
    const result = started;
    const runId = result?.runId;
    if (!runId) return result ?? {};

    let cancelledAt: number | undefined;
    const abort = () => {
      cancelledAt ??= Date.now();
      try {
        this.#ctx.repo.write(() =>
          this.apply(actorId, {
            type: "plugin.cancel",
            commandId: newId("pmc"),
            workspaceId: workspace,
            runId,
          }),
        );
      } catch {
        // The normal run/source watcher will retire the job if authority is
        // revoked while the MCP request is being cancelled.
      }
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    try {
      const deadline = Date.now() + 60_000;
      for (;;) {
        let run: ReturnType<PluginService["run"]>;
        try {
          run = this.run(actorId, workspace, runId);
        } catch (error) {
          if (cancelledAt !== undefined) {
            return {
              runId,
              status: "outcome_unknown",
              diagnostic: { code: "outcome_unknown", retry: "none" },
            };
          }
          throw error;
        }
        if (["succeeded", "failed", "cancelled", "outcome_unknown"].includes(run.status)) return run;
        const stopAt = cancelledAt === undefined ? deadline : Math.min(deadline, cancelledAt + 5_000);
        if (Date.now() >= stopAt) {
          return cancelledAt === undefined
            ? run
            : { ...run, status: "outcome_unknown", diagnostic: { code: "outcome_unknown", retry: "none" } };
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(100, stopAt - Date.now())));
      }
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  activity(
    actorId: string,
    workspace: string,
    agentId: string,
    history = false,
    conversationDrafts = false,
    reviewState = false,
  ): PluginActivity {
    const actor = this.#ctx.actor(actorId, workspace);
    const owner = `agent:${agentId}`;
    if (!this.#ctx.mayInspect(actor, owner)) reject("not_found");
    const agent = this.#ctx.repo.agent(agentId);
    if (!agent || agent.workspaceId !== workspace) reject("not_found");
    const seq = this.#ctx.changes(actorId, workspace, -1).seq;
    const latest = this.#ctx.repo.plugins.record(workspace, "activity", agentId)?.data as { id: string } | undefined;
    const empty = { seq, draft: null, run: null, proposal: null, installation: null };
    if (!latest) return empty;
    const stored = this.#ctx.repo.plugins.record(workspace, "draft", latest.id);
    if (!stored || stored.owner !== owner || !this.#ctx.mayReadDraft(actor, workspace, latest.id)) return empty;
    const activity = this.#activity(actorId, workspace, latest.id, history, reviewState);
    if (conversationDrafts && actor.kind === "operator")
      activity.conversationDraftCount = this.#ctx.repo.plugins.countDrafts(workspace, owner);
    return activity;
  }
  conversationDrafts(actorId: string, workspace: string, agentId: string) {
    return this.#drafts.conversationDrafts(this.#ctx.actor(actorId, workspace), workspace, agentId);
  }
  drafts(actorId: string, workspace: string) {
    return this.#drafts.list(this.#ctx.actor(actorId, workspace), workspace);
  }
  revision(actorId: string, workspace: string, id: string, revision: number, path?: string) {
    return this.#drafts.revision(this.#ctx.actor(actorId, workspace), workspace, id, revision, path);
  }
  textTrial(
    actorId: string,
    workspace: string,
    request: import("@ramulus/core").PluginTextRequest,
    signal: AbortSignal,
  ) {
    const actor = this.#ctx.actor(actorId, workspace, "approve");
    if ("draftId" in request) return this.#drafts.textTrial(actor, workspace, request, signal);
    const { installationId, generation, digest, actionId, input, safetyRevision } = request;
    const checked = () => {
      const current = this.#ctx.actor(actorId, workspace, "approve");
      if (current.session !== actor.session || this.#ctx.safety(workspace).revision !== safetyRevision)
        reject("scope_changed");
      const pkg = this.#catalog.lookup(current, workspace, installationId);
      this.#catalog.guard(current, pkg);
      const item = pkg.installation;
      if (
        item.generation !== generation ||
        item.digest !== digest ||
        item.status !== "active" ||
        !item.actions.includes(actionId) ||
        !pkg.subjects.includes(current.id) ||
        this.#catalog.unavailableActions(pkg).includes(actionId)
      )
        reject("scope_changed");
      return pkg;
    };
    return this.#runs.textTrial(
      actor,
      workspace,
      { draftId: installationId, revision: generation, digest, actionId, input },
      signal,
      checked,
    );
  }
  exportSource(actorId: string, workspace: string, id: string, revision: number) {
    return this.#drafts.exportSource(this.#ctx.actor(actorId, workspace, "approve"), workspace, id, revision);
  }
  directory(actorId: string, workspace: string, query: Parameters<PluginDrafts["directory"]>[2], signal: AbortSignal) {
    return this.#drafts.directory(this.#ctx.actor(actorId, workspace, "approve"), workspace, query, signal);
  }
  stageImport(actorId: string, cmd: Extract<PluginCommand, { type: "plugin.draft.import" }>) {
    return this.#drafts.stageImport(this.#ctx.authorize(actorId, cmd), cmd);
  }
  registry(actorId: string, workspace: string, query: Parameters<PluginDrafts["registry"]>[2], signal: AbortSignal) {
    return this.#drafts.registry(this.#ctx.actor(actorId, workspace, "approve"), workspace, query, signal);
  }
  prepareGithub(actorId: string, workspace: string, link: string, signal: AbortSignal) {
    return this.#drafts.prepareGithub(this.#ctx.actor(actorId, workspace, "approve"), workspace, link, signal);
  }
  prepareSource(actorId: string, workspace: string, raw: string) {
    return this.#drafts.prepareSource(this.#ctx.actor(actorId, workspace, "approve"), workspace, raw);
  }
  draftActivity(
    actorId: string,
    workspace: string,
    id: string,
    history = false,
    agentId?: string,
    reviewState = false,
  ) {
    const actor = this.#ctx.actor(actorId, workspace);
    const record = this.#ctx.repo.plugins.record(workspace, "draft", id);
    const owner = agentId === undefined ? actor.id : this.#ctx.conversationOwner(actor, workspace, agentId);
    if (!record || record.owner !== owner) reject("not_found");
    return this.#activity(actorId, workspace, id, history, reviewState);
  }
  #activity(actorId: string, workspace: string, id: string, history: boolean, reviewState: boolean): PluginActivity {
    const actor = this.#ctx.actor(actorId, workspace);
    const seq = this.#ctx.changes(actorId, workspace, -1).seq;
    const stored = this.#ctx.repo.plugins.record(workspace, "draft", id);
    if (!stored || !this.#ctx.mayInspect(actor, stored.owner) || !this.#ctx.mayReadDraft(actor, workspace, id))
      reject("not_found");
    const owner = stored.owner;
    const draft = this.#drafts.project(stored.data as PluginDraft, owner);
    const previous = this.#catalog.find(actor, workspace, draft.draftId);
    const installation =
      previous && previous.installation.status !== "removed"
        ? this.#catalog.present(previous, reviewState ? { restoreStatus: true } : undefined)
        : null;
    const expected = !draft.previewRevision
      ? null
      : (previous?.installation.generation ??
        this.#ctx.repo.plugins.initialGeneration(workspace, draft.draftId, actor.id));
    const proposal =
      expected === null
        ? null
        : this.#ctx.repo.plugins.latestProposal(workspace, owner, draft.draftId, expected, this.#ctx.now());
    let run = null;
    if (draft.runId) {
      try {
        run = this.#runs.inspect(actor, workspace, draft.runId);
      } catch {
        /* A revoked session has no interactive frame. */
      }
    }
    return {
      seq,
      draft,
      run,
      proposal: proposal && reviewState ? this.#drafts.reviewProposal(actor, proposal, previous) : proposal,
      installation,
      ...(history ? { buildHistory: buildHistory(this.#ctx, workspace, owner, id) } : {}),
    };
  }
  /** One coarse wake-up bit on the authenticated operator stream. Actual
   * draft metadata always requires an authorized workspace read. */
  watchFirstActivity(announce: (active: boolean) => void) {
    return this.#ctx.watchFirstActivity(announce);
  }
  subscribe(listener: (workspace: string) => void) {
    return this.#ctx.subscribe(listener);
  }
  watchSource(actorId: string, workspace: string, stop: () => void) {
    const actor = this.#ctx.actor(actorId, workspace, "builtin");
    return this.#ctx.watchSource(actor, workspace, stop);
  }
  changes(actorId: string, workspace: string, since: number) {
    const actor = this.#ctx.actor(actorId, workspace, "builtin");
    const changes = this.#ctx.changesFor(actor, workspace, since);
    if (actor.kind === "agent" && !actor.deviceGrant) {
      return {
        ...changes,
        events: changes.events.filter((event) => {
          switch (event.type) {
            case "plugin.run.changed":
              return this.#runs.visibleToCaller(actor, workspace, event.resourceId);
            case "plugin.draft.changed":
            case "plugin.preview.ready":
              return (
                this.#ctx.mayReadDraft(actor, workspace, event.resourceId) &&
                this.#ctx.repo.plugins.record(workspace, "draft", event.resourceId)?.owner === actor.id
              );
            case "plugin.installation.changed":
              return !actor.upstream || !!this.#catalog.find(actor, workspace, event.resourceId);
            case "plugin.access.changed":
              if (event.resourceId === "workspace") return true;
              if (actor.upstream) return false;
              if (event.resourceId.startsWith("prun-"))
                return this.#runs.visibleToCaller(actor, workspace, event.resourceId);
              return true;
            default:
              return false;
          }
        }),
      };
    }
    if (!actor.deviceGrant) return changes;
    return {
      ...changes,
      events: changes.events.filter(
        (event) =>
          event.type !== "plugin.run.changed" || this.#runs.visibleToCaller(actor, workspace, event.resourceId),
      ),
    };
  }
  list(actorId: string, workspace: string, cursor?: string, includeSlots = false, availability?: ActionAvailability) {
    const actor = this.#ctx.actor(actorId, workspace, "builtin");
    if (pluginDevice(actor)) {
      const page = this.#catalog.list(actor, workspace, cursor);
      return { ...page, items: page.items.map((item) => ({ ...item, actions: ["open"] })) };
    }
    return this.#catalog.list(actor, workspace, cursor, includeSlots, availability);
  }
  reviewModel(
    actorId: string,
    workspace: string,
    request: import("@ramulus/core").PluginModelInput,
    signal: AbortSignal,
  ) {
    return this.#runs.reviewModel(this.#ctx.actor(actorId, workspace, "approve"), workspace, request, signal);
  }
  pullTarget(actorId: string, workspace: string, id: string, signal: AbortSignal) {
    return this.#runs.pullTarget(this.#ctx.actor(actorId, workspace, "approve"), workspace, id, signal);
  }
  reviewPull(
    actorId: string,
    workspace: string,
    request: import("@ramulus/core").PluginPullRequest,
    signal: AbortSignal,
  ) {
    return this.#runs.reviewPull(this.#ctx.actor(actorId, workspace, "approve"), workspace, request, signal);
  }
  reviewTest(actorId: string, workspace: string, id: string, signal: AbortSignal) {
    return this.#runs.reviewTest(this.#ctx.actor(actorId, workspace, "approve"), workspace, id, signal);
  }
  reviewSelection(actorId: string, workspace: string, request: PluginSelectionRequest, signal: AbortSignal) {
    const actor = this.#ctx.actor(actorId, workspace, "approve");
    const pkg = this.#catalog.lookup(actor, workspace, request.installationId);
    return this.#runs.reviewSelection(actor, pkg, request, signal);
  }
  describe(actorId: string, workspace: string, id: string, action: string, availability?: ActionAvailability) {
    const actor = this.#ctx.actor(actorId, workspace);
    const pkg = this.#catalog.lookupAction(actor, workspace, id, action);
    const installation = this.#catalog.discover(actor, pkg, availability);
    if (!installation || !installation.actions.includes(action)) reject("not_found");
    const declared = pluginAction(pkg, action);
    if (declared.entries[0]?.kind === "toolRef") {
      const operation = this.#runs.operations.review(actor, pkg, declared);
      return { installation, action: declared, ...(operation ? { operation } : {}) };
    }
    if (
      declared.entries[0]?.kind === "host" &&
      actor.id === "local-operator" &&
      this.#ctx.options.trusted &&
      installation.status === "active"
    )
      return {
        installation,
        action: declared,
        systemAccess: {
          ...systemAccess(this.#ctx, actor, pkg),
          ...(declared.entries[0].service ? this.#runs.serviceInfo(actor, pkg, action) : {}),
        },
      };
    if (!declared.optionalUses.length) {
      const grant = toolAccess(this.#ctx, actor, pkg, declared);
      return { installation, action: declared, ...(grant ? { toolAccess: grant } : {}) };
    }
    return { installation, action: declared, availableOptional: this.#catalog.availableOptional(actor, declared) };
  }
  details(actorId: string, workspace: string, id: string, includeRecent = false, availability?: ActionAvailability) {
    return this.#catalog.details(
      this.#ctx.actor(actorId, workspace, "approve"),
      workspace,
      id,
      includeRecent,
      availability,
    );
  }
  async checkedRun(actorId: string, workspace: string, id: string, signal: AbortSignal) {
    await this.#runs.recheckTest(this.#ctx.actor(actorId, workspace, "builtin"), workspace, id, signal);
    return this.run(actorId, workspace, id);
  }
  run(actorId: string, workspace: string, id: string) {
    const actor = this.#ctx.actor(actorId, workspace, "builtin");
    const run = this.#runs.inspect(actor, workspace, id);
    if (pluginDevice(actor) && !storeRankingRun(run, workspace, id)) reject("not_found");
    return { ...run, seq: this.#ctx.changes(actorId, workspace, -1).seq };
  }
  draft(actorId: string, workspace: string, id: string) {
    return this.#drafts.read(this.#ctx.actor(actorId, workspace), workspace, id);
  }
  editingBase(actorId: string, workspace: string, id: string) {
    const actor = this.#ctx.actor(actorId, workspace, "edit");
    const stored = this.#ctx.repo.plugins.record(workspace, "draft", id);
    if (!stored || stored.owner !== actor.id || !this.#ctx.mayReadDraft(actor, workspace, id)) reject("not_found");
    if (this.#ctx.safety(workspace).enabled) reject("permission_denied");
    const { draftId, workspaceId, revision, sourceDigest, files } = stored.data as PluginDraft;
    if (draftId !== id || workspaceId !== workspace) reject("digest_mismatch");
    const { hostId, dataEpoch } = this.#ctx.options;
    return { hostId, dataEpoch, draftId, workspaceId, revision, sourceDigest, files };
  }
  proposal(actorId: string, workspace: string, id: string, reviewState = false) {
    return this.#drafts.proposal(this.#ctx.actor(actorId, workspace), workspace, id, reviewState);
  }
  upload(actorId: string, workspace: string, id: string, source: string) {
    return this.#drafts.upload(this.#ctx.actor(actorId, workspace, "edit"), workspace, id, source);
  }

  stageActivation(actorId: string, cmd: Extract<PluginCommand, { type: "plugin.activate" }>) {
    return this.#drafts.stageActivation(this.#ctx.authorize(actorId, cmd), cmd);
  }

  apply(actorId: string, cmd: PluginCommand): Record<string, string> | (() => Promise<Record<string, string> | void>) {
    const actor = this.#ctx.authorize(actorId, cmd);
    const workspace = cmd.workspaceId;
    switch (cmd.type) {
      case "plugin.workspace.root.open":
        return async () => ({
          workspaceRoot: JSON.stringify(await this.#workspaceBatches.open(actor, workspace, cmd)),
        });
      case "plugin.workspace.batch.preview":
        return async () => ({
          workspacePreview: JSON.stringify(await this.#workspaceBatches.preview(actor, workspace, cmd)),
        });
      case "plugin.workspace.batch.apply":
        return async () => {
          const result = await this.#workspaceBatches.apply(actor, workspace, cmd);
          return result;
        };
      case "plugin.hook.approve":
      case "plugin.automation.approve":
        return this.automations.approve(actor.id, cmd);
      case "plugin.hook.revoke":
        return this.automations.revoke(actor.id, workspace, cmd.authorizationId, "turnHook");
      case "plugin.automation.revoke":
        return this.automations.revoke(actor.id, workspace, cmd.authorizationId);
      case "plugin.safeMode": {
        const previous = this.#ctx.safety(workspace);
        if (previous.revision !== cmd.expectedRevision) reject("generation_conflict");
        const revision = previous.revision + 1;
        this.#ctx.repo.plugins.saveRecord({
          workspace,
          kind: "safety",
          id: "workspace",
          owner: "*",
          data: { enabled: cmd.enabled, revision },
        });
        if (cmd.enabled) {
          this.#ctx.repo.afterCommit(() => this.#ctx.options.trusted?.retire(workspace));
          const ids = new Set(
            [
              ...this.#ctx.repo.plugins.records("installation", workspace),
              ...this.#ctx.repo.plugins.records("draft", workspace),
            ].map((row) => row.id),
          );
          for (const id of ids) if (id !== "builtin-changes-ranking") this.#runs.invalidate(workspace, id, "all");
          this.#runs.cancelAutomation(workspace);
          this.#ctx.repo.afterCommit(() => this.automations.retireHooks(workspace));
          this.#drafts.suspend(workspace);
          this.#ctx.repo.afterCommit(() => this.sync.suspend());
        }
        this.#ctx.notify("*", {
          workspaceId: workspace,
          type: "plugin.access.changed",
          status: cmd.enabled ? "revoked" : "granted",
          resourceId: "workspace",
          revision,
          commandId: cmd.commandId,
        });
        return { revision: String(revision) };
      }
      case "plugin.sync":
        return reject("permission_denied");
      case "plugin.draft.import":
        return this.#drafts.importSource(actor, cmd);
      case "plugin.draft.create":
        return this.#drafts.create(actor, cmd);
      case "plugin.draft.delete":
        return this.#drafts.remove(actor, cmd);
      case "plugin.draft.cancel":
      case "plugin.draft.retry":
        return this.#drafts.resumeOrCancel(actor, cmd);
      case "plugin.draft.fork":
        return this.#drafts.fork(actor, cmd);
      case "plugin.draft.checkpoint":
        return this.#drafts.checkpoint(actor, cmd);
      case "plugin.preview.start":
        return this.#drafts.preview(actor, cmd);
      case "plugin.operation.run": {
        const pkg = this.#catalog.lookup(actor, workspace, cmd.installationId);
        this.#catalog.guard(actor, pkg);
        const operation = this.#runs.operations.accept(actor, pkg, pluginAction(pkg, cmd.actionId), cmd);
        return this.#runs.invoke(
          actor,
          pkg,
          {
            type: "plugin.invoke",
            commandId: cmd.commandId,
            workspaceId: workspace,
            installationId: cmd.installationId,
            actionId: cmd.actionId,
            input: {},
            resourceRefs: [],
            generation: cmd.expectedGeneration,
          },
          { operation },
        );
      }
      case "plugin.service.start":
      case "plugin.service.stop":
      case "plugin.service.reconcile": {
        const pkg = this.#catalog.lookup(actor, workspace, cmd.installationId);
        this.#catalog.guard(actor, pkg);
        const access = {
          ...systemAccess(this.#ctx, actor, pkg),
          ...this.#runs.serviceInfo(actor, pkg, cmd.serviceId),
        };
        const entry = pluginAction(pkg, cmd.serviceId).entries[0];
        if (
          entry?.kind !== "host" ||
          !entry.service ||
          !access.trusted ||
          !pkg.installation.actions.includes(cmd.serviceId)
        )
          reject("permission_denied");
        if (pkg.installation.generation !== cmd.expectedGeneration) reject("generation_conflict");
        if (cmd.type === "plugin.service.stop") return this.#runs.stopService(pkg, cmd.serviceId, cmd.runId);
        if (cmd.type === "plugin.service.reconcile") {
          if (
            access.serviceIssue !== "outcome_unknown" ||
            access.serviceIssueRunId !== cmd.runId ||
            cmd.binding !== access.binding ||
            cmd.digest !== pkg.installation.digest
          ) {
            reject("consent_expired");
          }
          return this.#runs.reconcileService(
            actor,
            pkg,
            cmd.serviceId,
            cmd.runId,
            cmd.expectedGeneration,
            cmd.digest,
            cmd.binding,
            cmd.commandId,
          );
        }
        if (cmd.binding !== access.binding || cmd.digest !== pkg.installation.digest) reject("consent_expired");
        return this.#runs.invoke(
          actor,
          pkg,
          {
            type: "plugin.invoke",
            commandId: cmd.commandId,
            workspaceId: workspace,
            installationId: cmd.installationId,
            generation: cmd.expectedGeneration,
            actionId: cmd.serviceId,
            input: {},
            resourceRefs: [],
          },
          { serviceSeconds: cmd.seconds },
        );
      }
      case "plugin.tool.access": {
        const pkg = this.#catalog.lookup(actor, workspace, cmd.installationId);
        this.#catalog.guard(actor, pkg);
        const result = setToolAccess(this.#ctx, actor, pkg, pluginAction(pkg, cmd.actionId), cmd);
        if (!cmd.enabled) this.#runs.revokeTool(workspace, cmd.installationId, cmd.actionId, cmd.agentId);
        return result;
      }
      case "plugin.host.trust": {
        const pkg = this.#catalog.lookup(actor, workspace, cmd.installationId);
        this.#catalog.guard(actor, pkg);
        return setSystemTrust(this.#ctx, actor, pkg, cmd);
      }
      case "plugin.keep":
        return this.#drafts.keep(actor, cmd);
      case "plugin.propose":
        return this.#drafts.propose(actor, cmd);
      case "plugin.prepare":
      case "plugin.activate":
        return this.#drafts.approve(actor, cmd);
      case "plugin.selection":
        return this.#runs.selection(actor, this.#catalog.lookup(actor, workspace, cmd.installationId), cmd);
      case "plugin.invoke": {
        const pkg = this.#catalog.lookupAction(actor, workspace, cmd.installationId, cmd.actionId);
        return this.#runs.invoke(actor, pkg, cmd);
      }
      case "plugin.model.send":
        return this.#runs.sendModel(actor, cmd);
      case "plugin.pull.create":
        return this.#runs.createPull(actor, cmd);
      case "plugin.task.start":
        return this.#runs.startTest(actor, cmd);
      case "plugin.patch.apply":
        return this.#runs.applyPatch(actor, cmd);
      case "plugin.input":
        return this.#runs.input(actor, cmd);
      case "plugin.view.release":
        return this.#runs.release(actor, cmd);
      case "plugin.cancel":
      case "plugin.preview.stop":
        return this.#runs.cancel(actor, workspace, cmd.runId);
      case "plugin.pin":
      case "plugin.rollback":
      case "plugin.uninstall":
      case "plugin.permission.revoke":
      case "plugin.data.delete":
      case "plugin.enable":
      case "plugin.disable":
        return this.#catalog.manage(actor, cmd);
    }
  }
}
