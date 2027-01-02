import { createHash } from "node:crypto";
import {
  PLUGIN_HOME,
  type PluginActionDocs,
  type PluginActivity,
  type PluginAgentTool,
  type PluginAgentTools,
  type PluginCommand,
  type PluginDraft,
  type PluginEditReference,
  PluginGuide,
  PluginPageProgram,
  type PluginPushRequest,
  type PluginSelectionRequest,
  remotePluginRun,
  storeRankingRun,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import { setToolAccess, toolAccess } from "./agent-tools.ts";
import { PluginAutomations } from "./automation.ts";
import { sourceDigest } from "./build.ts";
import { buildHistory } from "./build-history.ts";
import {
  type ActionAvailability,
  builtinRankingId,
  PluginCatalogService,
  type PluginPackage,
  pluginAction,
} from "./catalog.ts";
import {
  type DraftCopyScope,
  devicePanelRequest,
  type PluginActor,
  PluginContext,
  type PluginOptions,
  pluginDevice,
  pluginSessionPolicy,
  pluginSupportForActor,
  reject,
} from "./context.ts";
import { setDeviceAccess } from "./device-panels.ts";
import { PluginDrafts } from "./drafts.ts";
import { retireExecutionGrants } from "./removal.ts";
import { PluginRuns } from "./runs.ts";
import { loadProgram } from "./scripts.ts";
import { PersonalSync } from "./sync.ts";
import { hasStoredSystemGrant, setSystemTrust, systemAccess } from "./system-trust.ts";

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

/** Only project static data after the catalog has authorized this exact action. */
type PluginActionDocumentation = {
  pluginDescription?: string;
  description?: string;
  examples?: PluginActionDocs["examples"];
  guide?: true;
};

function actionDocs(pkg: PluginPackage, id: string): PluginActionDocumentation {
  if (pkg.builtin === "changes-ranking") {
    return id === "count"
      ? {
          description: "Count changed files in this workspace. Set staged to true to count only staged changes.",
          examples: [{ input: { staged: true } }],
        }
      : {
          description: "Rank changed files by line count, with staged and unstaged changes shown separately.",
          examples: [{ input: { includeTests: true }, description: "Include test files in the ranking." }],
        };
  }
  if (!pkg.script) return {};
  const { description, actionDocs, guide } = pkg.script;
  const docs = actionDocs && Object.hasOwn(actionDocs, id) ? actionDocs[id] : undefined;
  const actionDescription = docs?.description ?? description;
  return {
    ...(description ? { pluginDescription: description } : {}),
    ...(actionDescription ? { description: actionDescription } : {}),
    ...(docs?.examples ? { examples: docs.examples } : {}),
    ...(guide ? { guide: true as const } : {}),
  };
}

export class PluginService {
  readonly #ctx: PluginContext;
  readonly #catalog: PluginCatalogService;
  readonly automations: PluginAutomations;
  readonly #runs: PluginRuns;
  readonly #drafts: PluginDrafts;
  readonly sync: PersonalSync;

  constructor(options: PluginOptions) {
    this.#ctx = new PluginContext(options);
    this.#catalog = new PluginCatalogService(this.#ctx, (next, change) => {
      const { workspaceId, installationId, status } = next.installation;
      const preserveTrust = change === "system-update" ? workspaceId : undefined;
      const retire = retireExecutionGrants(options.repo.plugins, next.installation, preserveTrust);
      if (change !== "system-update") retire.add(workspaceId);
      if (status !== "active" || change === "withdraw" || change === "recovery")
        this.#runs.invalidate(workspaceId, installationId, "all");
      else if (change === "update" || change === "system-update") this.#runs.replace(next);
      else this.#runs.invalidate(workspaceId, installationId);
      options.repo.afterCommit(() => {
        this.automations.retireHooks(undefined, installationId);
        for (const scope of retire) options.trusted?.retire(scope, installationId);
      });
    });
    this.#runs = new PluginRuns(this.#ctx, this.#catalog);
    this.automations = new PluginAutomations(this.#ctx, this.#catalog, this.#runs);
    this.#drafts = new PluginDrafts(this.#ctx, this.#runs, this.#catalog);
    this.sync = new PersonalSync(this.#ctx, this.#drafts);
  }

  /** A queued correction or a new native turn must not acquire the
   * handles from the previous caller by replaying its command ID. */
  agentReceiptAuthority(actorId: string, workspace: string) {
    const actor = this.#ctx.options.resolve(actorId, workspace);
    if (!actor || actor.kind !== "agent" || !actor.session || (actor.authority ?? actor.id) !== actorId) return null;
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

  #agent(actorId: string, workspace: string) {
    const actor = this.#ctx.options.resolve(actorId, workspace);
    if (
      actor?.kind !== "agent" ||
      (actor.authority ?? actor.id) !== actorId ||
      (actor.upstream && !actor.delegation) ||
      pluginSessionPolicy(actor).distributionId === "unknown"
    )
      return;
    return actor;
  }

  restrictedAgent(actorId: string, workspace: string) {
    return !this.#agent(actorId, workspace);
  }

  /** Recheck browser sessions and Agent turn origins after the shared runtime probe.
   * Operators use the Host catalog even when no workspace is open. */
  async capabilities(actorId?: string, agentWorkspace?: string) {
    const resolve = (): PluginActor | undefined => {
      if (!actorId) return;
      if (agentWorkspace !== undefined) return this.#agent(actorId, agentWorkspace);
      if (actorId === "local-operator" || actorId.startsWith("browser:")) return this.#ctx.actor(actorId, PLUGIN_HOME);
    };
    const actor = resolve();
    const ready = actor && this.prepareRuntime();
    if (ready) await ready;
    return pluginSupportForActor(this.support(), ready ? resolve() : actor);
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
  }

  prepareRuntime(workspace?: string) {
    if (!this.#ctx.options.prepareRuntime || this.#ctx.options.scripts) return;
    // Passive catalog and Agent discovery must stay cheap for an empty
    // workspace. Only a known installation needs an execution projection.
    if (
      workspace &&
      !this.#ctx.repo.plugins
        .records("installation", workspace)
        .some((row) => (row.data as PluginPackage).installation.origin === "private")
    )
      return;
    return this.#ctx.prepareRuntime();
  }

  /** Reject unshared invocations before creating a device receipt. The
   * transaction rechecks the grant after any asynchronous runtime startup. */
  allowsDevicePanel(id: string, cmd: PluginCommand) {
    if (cmd.type !== "plugin.invoke" || !devicePanelRequest(cmd)) return false;
    try {
      const actor = this.#ctx.actor(id, cmd.workspaceId, "builtin");
      if (actor.kind !== "device") return false;
      const pkg = this.#catalog.lookupAction(actor, cmd.workspaceId, cmd.installationId, cmd.actionId);
      return pkg.installation.generation === cmd.generation;
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      return false;
    }
  }

  prepareDevicePanels(id: string, workspace: string) {
    if (!this.#ctx.options.prepareRuntime || this.#ctx.options.scripts) return;
    if (
      this.#ctx.repo.plugins.records("deviceAccess", workspace).some((row) => {
        const recipients = (row.data as { devices?: unknown } | null)?.devices;
        return row.owner === "local-operator" && Array.isArray(recipients) && recipients.includes(id);
      })
    )
      return this.#ctx.prepareRuntime();
  }

  prepareCommand(actorId: string, cmd: PluginCommand) {
    if (!this.#ctx.options.prepareRuntime || this.#ctx.options.scripts) return;
    // Never wait on a probe to stop work, withdraw access or use a builtin.
    if (
      ("installationId" in cmd && cmd.installationId === builtinRankingId) ||
      (cmd.type === "plugin.device.access" && !cmd.enabled) ||
      (cmd.type.startsWith("plugin.draft.") && cmd.type !== "plugin.draft.import") ||
      [
        "plugin.safeMode",
        "plugin.disable",
        "plugin.uninstall",
        "plugin.cancel",
        "plugin.input",
        "plugin.view.release",
        "plugin.preview.stop",
        "plugin.service.stop",
        "plugin.permission.revoke",
        "plugin.hook.revoke",
        "plugin.automation.revoke",
      ].includes(cmd.type)
    )
      return;
    const actor = this.#ctx.authorize(actorId, cmd);
    if (!pluginDevice(actor) || this.allowsDevicePanel(actorId, cmd)) return this.prepareRuntime();
  }

  support() {
    return this.#catalog.support();
  }

  /** Overlap the shared runtime probe with native session startup. Never
   * retain the catalog or grants for the later dispatch. */
  async warmAgentTools(actorId: string, workspace: string) {
    if (!this.#ctx.options.prepareRuntime || this.#ctx.options.scripts) return;
    const actor = this.#agent(actorId, workspace);
    if (!actor || this.#ctx.safety(workspace).enabled) return;
    const visible = this.#ctx.repo.plugins.records("installation", workspace).some((row) => {
      const pkg = row.data as PluginPackage;
      return (
        pkg.installation.origin === "private" &&
        pkg.installation.status === "active" &&
        this.#catalog.acceptsEntry(actor, pkg) &&
        (this.#catalog.discover(actor, pkg)?.actions.length || hasStoredSystemGrant(this.#ctx, actor, pkg))
      );
    });
    if (visible) await this.#ctx.prepareRuntime();
  }

  /**
   * Project the currently visible Agent actions into stable tool descriptors.
   * This is discovery only. Every invocation still goes through the normal
   * command route, which rechecks identity, generation, digest and grants.
   */
  agentTools(actorId: string, workspace: string, includeDocs = true): PluginAgentTools {
    const actor = this.#ctx.actor(actorId, workspace, "builtin");
    // Paired devices can browse the safe builtin catalog, but must not learn
    // private installation metadata through an Agent-oriented projection.
    if (pluginDevice(actor)) return [];
    const tools: PluginAgentTool[] = [];
    let cursor = "";
    for (let pageNo = 0; pageNo < 16; pageNo++) {
      // The catalog has already authorized each listed action. Reuse that
      // synchronous snapshot for descriptors, never for invocation.
      const visible = new Map<string, PluginPackage>();
      const page = this.#catalog.list(actor, workspace, cursor, false, {}, visible);
      for (const item of page.items) {
        if (item.status !== "active" || item.unavailable || (page.safeMode?.enabled && item.origin !== "builtin"))
          continue;
        const pkg = visible.get(item.installationId);
        if (!pkg) continue;
        for (const actionId of item.actions) {
          if (item.unavailableActions?.includes(actionId)) continue;
          const action = pluginAction(pkg, actionId);
          const entry = action.entries[0];
          if (!entry || ("service" in entry && entry.service) || !action.slots.includes("agent.action")) continue;
          const installation = pkg.installation;
          const docs = includeDocs ? actionDocs(pkg, action.id) : undefined;
          tools.push({
            // Installation and action IDs may both contain '-', so concatenating
            // the two fields is ambiguous. A short hash keeps the tool ID
            // bounded while the actual immutable references remain explicit below.
            id: pluginAgentToolId(installation.installationId, action.id, installation.generation, installation.digest),
            title: `${installation.title} · ${action.id}`,
            ...docs,
            description: docs?.description ?? `Run the ${action.id} action from ${installation.title}.`,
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
    if (!this.#ctx.conversationInWorkspace(agentId, workspace)) reject("not_found");
    const seq = this.#ctx.changes(actorId, workspace, -1).seq;
    const latest = this.#ctx.repo.plugins.record(workspace, "activity", agentId)?.data as
      | { id: string; recent?: string[] }
      | undefined;
    const empty = { seq, draft: null, run: null, proposal: null, installation: null };
    if (!latest) return empty;
    if (actor.kind === "operator") {
      // A private edit must neither displace another operator's last visible
      // card nor appear in the count next to that operator's draft list.
      const visible = new Set<string>();
      for (const { draftId, scope } of this.#ctx.repo.plugins.draftScopes(owner)) {
        if (this.#ctx.mayReadDraft(actor, workspace, draftId, scope)) visible.add(draftId);
      }
      const current = (latest.recent ?? [latest.id]).find((id) => visible.has(id)) ?? visible.values().next().value;
      if (!current) return empty;
      const activity = this.#activity(actorId, workspace, current, history, reviewState);
      if (conversationDrafts) activity.conversationDraftCount = visible.size;
      return activity;
    }
    const stored = this.#ctx.repo.plugins.record(workspace, "draft", latest.id);
    if (!stored || stored.owner !== owner || !this.#ctx.mayReadDraft(actor, workspace, latest.id)) return empty;
    return this.#activity(actorId, workspace, latest.id, history, reviewState);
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
      "installed",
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
  compareSource(
    actorId: string,
    workspace: string,
    ref: Parameters<PluginDrafts["compareSource"]>[2],
    signal: AbortSignal,
  ) {
    return this.#drafts.compareSource(this.#ctx.actor(actorId, workspace, "approve"), workspace, ref, signal);
  }
  releaseSource(actorId: string, workspace: string, ticket: Parameters<PluginDrafts["releaseSource"]>[2]) {
    this.#drafts.releaseSource(this.#ctx.actor(actorId, workspace, "approve"), workspace, ticket);
  }
  prepareSource(actorId: string, workspace: string, raw: string) {
    return this.#drafts.prepareSource(this.#ctx.actor(actorId, workspace, "approve"), workspace, raw);
  }
  startDraftCopy(actorId: string, reference: PluginEditReference, agentId: string, commandId: string) {
    const actor = this.#ctx.actor(actorId, reference.workspaceId, "approve");
    return this.#drafts.startCopy(actor, reference, agentId, commandId);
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
    // The single-card read also serves an explicitly retained draft whose
    // conversation has since been removed. The index still requires a live Agent.
    if (agentId !== undefined && actor.kind !== "operator") reject("not_found");
    const owner = agentId === undefined ? actor.id : `agent:${agentId}`;
    if (!record || record.owner !== owner) reject("not_found");
    return this.#activity(actorId, workspace, id, history, reviewState);
  }
  #activity(actorId: string, workspace: string, id: string, history: boolean, reviewState: boolean): PluginActivity {
    const actor = this.#ctx.actor(actorId, workspace);
    const seq = this.#ctx.changes(actorId, workspace, -1).seq;
    const stored = this.#ctx.repo.plugins.record(workspace, "draft", id);
    if (!stored || !this.#ctx.mayOpenDraft(actor, workspace, id, stored.owner)) reject("not_found");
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
    const scope =
      actor.kind === "operator" && owner.startsWith("agent:")
        ? (this.#ctx.repo.plugins.record(workspace, "draftScope", id)?.data as DraftCopyScope | string | undefined)
        : undefined;
    return {
      seq,
      draft,
      run,
      ...(scope && typeof scope === "object" && scope.operator === actor.id && scope.original.workspaceId === workspace
        ? { editOriginal: scope.original }
        : {}),
      proposal: proposal && reviewState ? this.#drafts.reviewProposal(actor, proposal, previous) : proposal,
      installation,
      ...(installation && previous?.draftRevision ? { installedRevision: previous.draftRevision } : {}),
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
  /** Invalidate the operator's sharing choices without exposing the device roster or revoking any panel. */
  panelDevicesChanged() {
    this.#ctx.repo.write(() =>
      this.#ctx.notify(
        "local-operator",
        {
          workspaceId: PLUGIN_HOME,
          type: "plugin.access.changed",
          resourceId: "devices",
          status: "expired",
          revision: 0,
        },
        true,
      ),
    );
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
      const page = this.#catalog.list(actor, workspace, cursor, false, {
        remoteViews: actor.kind === "device" && availability?.remoteViews === true,
      });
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
  async measureTargets(
    actorId: string,
    workspace: string,
    installationId: string,
    actionId: string,
    signal: AbortSignal,
  ) {
    return this.#runs.operations.measureTargets(() => {
      const actor = this.#ctx.actor(actorId, workspace, "approve");
      const pkg = this.#catalog.lookup(actor, workspace, installationId);
      this.#catalog.guard(actor, pkg);
      return { actor, pkg, action: pluginAction(pkg, actionId) };
    }, signal);
  }
  pushTarget(actorId: string, workspace: string, id: string, signal: AbortSignal) {
    return this.#runs.pushTarget(this.#ctx.actor(actorId, workspace, "approve"), workspace, id, signal);
  }
  reviewPush(actorId: string, workspace: string, request: PluginPushRequest, signal: AbortSignal) {
    return this.#runs.reviewPush(this.#ctx.actor(actorId, workspace, "approve"), workspace, request, signal);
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
  reviewWorkspaceBatch(
    actorId: string,
    workspace: string,
    request: import("@ramulus/core").PluginWorkspaceReviewRequest,
    signal: AbortSignal,
  ) {
    return this.#runs.reviewWorkspaceBatch(this.#ctx.actor(actorId, workspace, "approve"), workspace, request, signal);
  }
  reviewSelection(actorId: string, workspace: string, request: PluginSelectionRequest, signal: AbortSignal) {
    const actor = this.#ctx.actor(actorId, workspace, "approve");
    const pkg = this.#catalog.lookup(actor, workspace, request.installationId);
    return this.#runs.reviewSelection(actor, pkg, request, signal);
  }
  guide(actorId: string, workspace: string, id: string, action: string, generation: number): PluginGuide {
    const actor = this.#ctx.actor(actorId, workspace);
    const pkg = this.#catalog.lookupAction(actor, workspace, id, action);
    this.#catalog.guard(actor, pkg);
    const installation = this.#catalog.discover(actor, pkg, {});
    if (
      !installation ||
      installation.status !== "active" ||
      installation.generation !== generation ||
      !installation.actions.includes(action) ||
      this.#catalog.unavailableActions(pkg, actor).includes(action)
    )
      reject(installation?.generation !== generation ? "generation_conflict" : "not_found");
    const declared = pluginAction(pkg, action);
    const entry = declared.entries[0];
    if (!entry || ("service" in entry && entry.service) || !declared.slots.includes("agent.action"))
      reject("not_found");
    return PluginGuide.parse({
      workspaceId: workspace,
      installationId: id,
      actionId: action,
      generation: installation.generation,
      digest: pkg.installation.digest,
      trust: "untrusted",
      markdown: pkg.script?.guide ?? null,
    });
  }

  describe(actorId: string, workspace: string, id: string, action: string, availability?: ActionAvailability) {
    const actor = this.#ctx.actor(actorId, workspace);
    const pkg = this.#catalog.lookupAction(actor, workspace, id, action);
    const installation = this.#catalog.discover(actor, pkg, availability);
    if (!installation || !installation.actions.includes(action)) reject("not_found");
    const declared = pluginAction(pkg, action);
    const details = {
      installation,
      action: declared,
      ...(availability?.actionDocs === false ? {} : actionDocs(pkg, action)),
    };
    if (declared.entries[0]?.kind === "toolRef") {
      const operation = this.#runs.operations.review(actor, pkg, declared);
      return { ...details, ...(operation ? { operation } : {}) };
    }
    if (
      declared.entries[0]?.kind === "host" &&
      workspace !== PLUGIN_HOME &&
      actor.id === "local-operator" &&
      this.#ctx.options.trusted &&
      installation.status === "active"
    )
      return {
        ...details,
        systemAccess: {
          ...systemAccess(this.#ctx, actor, pkg, action),
          ...(declared.entries[0].service ? this.#runs.serviceInfo(actor, pkg, action) : {}),
        },
      };
    if (!declared.optionalUses.length) {
      const grant = toolAccess(this.#ctx, actor, pkg, declared);
      return { ...details, ...(grant ? { toolAccess: grant } : {}) };
    }
    return { ...details, availableOptional: this.#catalog.availableOptional(actor, declared) };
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
    const seq = this.#ctx.changes(actorId, workspace, -1).seq;
    if (pluginDevice(actor) && !storeRankingRun(run, workspace, id)) {
      const { runId, workspaceId, installationId, generation, actionId, mode, status, frame, diagnostic } = run;
      const panel = {
        runId,
        workspaceId,
        installationId,
        generation,
        actionId,
        mode,
        status,
        seq,
        ...(status === "succeeded" && frame ? { frame } : {}),
        ...(diagnostic
          ? {
              diagnostic: {
                code: diagnostic.code,
                retry: diagnostic.retry,
                ...(diagnostic.retryAt !== undefined ? { retryAt: diagnostic.retryAt } : {}),
              },
            }
          : {}),
      };
      if (actor.kind !== "device" || !remotePluginRun(panel, workspace, id)) reject("not_found");
      return panel;
    }
    return { ...run, seq };
  }
  /** Page bytes are requested separately and never enter a run, event or receipt. */
  pageProgram(actorId: string, workspace: string, id: string, generation: number, revision: number) {
    const actor = this.#ctx.actor(actorId, workspace, "approve");
    if (actor.upstream || actor.delegation) reject("permission_denied");
    const { pkg, preview } = this.#runs.pageView(actor, workspace, id, generation, revision);
    const { installationId, digest } = pkg.installation;
    const { draftRevision, script } = pkg;
    if (!script || !draftRevision) reject("not_found");
    // Use source access, not the broader compiled-preview exception at PLUGIN_HOME.
    const source = this.#drafts.revision(actor, workspace, installationId, draftRevision, "page.tsx");
    const store = this.#ctx.repo.plugins;
    let expected = pkg.draftSourceDigest;
    if (preview) {
      // Automatic samples are prepared before the build record is committed.
      const draft = store.record(workspace, "draft", installationId);
      const head = draft?.data as PluginDraft | undefined;
      const build = store.record(workspace, "build", `${installationId}.${draftRevision}`);
      const compiled = build?.data as { ok?: boolean; digest?: string; sourceDigest?: string } | undefined;
      if (
        head?.previewRevision !== draftRevision ||
        head.previewDigest !== digest ||
        build?.owner !== draft?.owner ||
        !compiled?.ok ||
        compiled.digest !== digest
      )
        reject("stale_frame");
      expected = compiled.sourceDigest;
    }
    if (sourceDigest(source.files) !== expected) reject("digest_mismatch");
    const program = loadProgram(store, workspace, installationId, script);
    let code: unknown;
    try {
      code = JSON.parse(program)?.page;
    } catch {
      reject("incompatible_contract");
    }
    const page = PluginPageProgram.safeParse({ code });
    if (!page.success || !page.data.code.trim()) reject("incompatible_contract");
    return page.data;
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
      case "plugin.hook.approve":
      case "plugin.automation.approve":
        return this.automations.approve(actor.id, cmd);
      case "plugin.hook.revoke":
      case "plugin.automation.revoke":
        return this.automations.revoke(actor.id, cmd);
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
          const retire = retireExecutionGrants(this.#ctx.repo.plugins);
          retire.add(workspace);
          this.#runs.suspend();
          this.#drafts.suspend();
          this.#ctx.repo.afterCommit(() => {
            this.automations.retireHooks();
            this.sync.suspend();
            for (const scope of retire) this.#ctx.options.trusted?.retire(scope);
          });
        }
        this.#ctx.notify(
          "*",
          {
            workspaceId: workspace,
            type: "plugin.access.changed",
            status: cmd.enabled ? "revoked" : "granted",
            resourceId: "workspace",
            revision,
            commandId: cmd.commandId,
          },
          true,
        );
        return { revision: String(revision) };
      }
      case "plugin.sync":
        return reject("permission_denied");
      case "plugin.draft.applyCopy":
        return this.#drafts.applyCopy(actor, cmd);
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
          ...systemAccess(this.#ctx, actor, pkg, cmd.serviceId),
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
      case "plugin.device.access": {
        const pkg = this.#catalog.lookup(actor, workspace, cmd.installationId);
        if (cmd.enabled) this.#catalog.guard(actor, pkg);
        const result = setDeviceAccess(this.#ctx, actor, pkg, cmd);
        if (!cmd.enabled) this.#runs.revokeAction(workspace, cmd.installationId, "open", cmd.deviceId);
        return result;
      }
      case "plugin.tool.access": {
        const pkg = this.#catalog.lookup(actor, workspace, cmd.installationId);
        this.#catalog.guard(actor, pkg);
        const result = setToolAccess(this.#ctx, actor, pkg, pluginAction(pkg, cmd.actionId), cmd);
        if (!cmd.enabled) this.#runs.revokeAction(workspace, cmd.installationId, cmd.actionId, `agent:${cmd.agentId}`);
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
      case "plugin.model.process":
        return this.#runs.processModel(actor, cmd);
      case "plugin.model.send":
        return this.#runs.sendModel(actor, cmd);
      case "plugin.pull.create":
        return this.#runs.createPull(actor, cmd);
      case "plugin.git.push":
        return this.#runs.push(actor, cmd);
      case "plugin.task.start":
        return this.#runs.startTest(actor, cmd);
      case "plugin.workspace.batch.apply":
      case "plugin.git.stage":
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
