import {
  type ChangedFile,
  isPluginMeasurement,
  PLUGIN_HOME,
  type PluginCapability,
  type PluginCommand,
  PluginDigest,
  PluginEditReference,
  PluginEffects,
  type PluginSupport,
  pluginRuntimePolicy,
  remotePluginCommand,
  storePluginChanges,
  storePluginRequest,
  storePluginSupport,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { PluginBuilder } from "./build.ts";
import type { PluginPackage } from "./catalog.ts";
import type { PluginRecord, PluginUpdate } from "./ports.ts";

export type DraftCopyScope = { operator: string; original: PluginEditReference };

export type PluginActor = {
  /** A Companion's turn authority is distinct from its persistent author ID. */
  authority?: string;
  id: string;
  kind: "operator" | "agent" | "device";
  readOnly: boolean;
  session: string;
  channel?: "web" | "cli";
  /** A paired operator can also initiate a turn or steer an existing one. */
  deviceGrant?: string;
  /** Internal browser session hash of the root initiator, including delegated turns. */
  browserSession?: string;
  capabilities?: readonly PluginCapability[];
  delegated?: readonly PluginCapability[];
  /** Authenticated initiators, nearest first. Never supplied by plugin code. */
  upstream?: readonly string[];
  /** Host-only digest of the authenticated chain. Never serialized to a client. */
  delegation?: string;
};
export function pluginDevice(actor: PluginActor) {
  return actor.kind === "device" ? actor.id : actor.deviceGrant;
}

export function devicePanelRequest({ type, commandId: _id, ...input }: PluginCommand) {
  return remotePluginCommand(type, input);
}
const local = pluginRuntimePolicy("cli");
const web = pluginRuntimePolicy("web");
const unverified = pluginRuntimePolicy("unknown");

/** Called only on actors resolved against live credentials by the Host.
 * CLI and local operator share credentials, so neither proves a desktop build. */
export function pluginSessionPolicy(actor: PluginActor) {
  if (!actor.session || pluginDevice(actor)) return unverified;
  if (actor.kind === "operator") {
    if (actor.id === "local-operator" && !actor.browserSession && actor.channel !== "web") return local;
    if (actor.id.startsWith("browser:") && actor.id.length > 8 && actor.channel !== "cli") return web;
  }
  if (actor.kind === "agent" && actor.id.startsWith("agent:") && actor.id.length > 6) {
    if (actor.channel === "web") return web;
    if (actor.channel === "cli" && !actor.browserSession) return local;
  }
  return unverified;
}

/**
 * Single capability admission used by Host-owned plugin bridges. The runtime
 * channel is the hard ceiling, then the authenticated principal and delegated
 * chain narrow it further. A missing dimension means the actor is using the
 * channel's ordinary default set.
 */
export function requirePluginCapability(actor: PluginActor, capability: PluginCapability) {
  if (!actor.session) reject("permission_denied");
  if (!pluginChannelSupports(actor, capability)) reject("unsupported_channel");
  if (!withinPluginScope(actor, capability)) reject("permission_denied");
  return capability;
}

/**
 * Non-throwing form for discovery and projection paths. Runtime effects must
 * still call `requirePluginCapability` at the point of use. Keeping this
 * predicate beside the throwing helper prevents discovery from accidentally
 * applying a different intersection of channel, principal and delegation.
 */
export function hasPluginCapability(actor: PluginActor, capability: PluginCapability) {
  return !!actor.session && pluginChannelSupports(actor, capability) && withinPluginScope(actor, capability);
}

function withinPluginScope(actor: PluginActor, capability: PluginCapability) {
  return (
    (!actor.readOnly || PluginEffects[capability] === "read") &&
    (!actor.capabilities || actor.capabilities.includes(capability)) &&
    (!actor.delegated || actor.delegated.includes(capability))
  );
}

/** Team files belong to the local operator. Browser and delegated sessions cannot read them. */
export function canUsePluginDirectory(actor: PluginActor) {
  return (
    actor.kind === "operator" &&
    actor.id === "local-operator" &&
    !actor.readOnly &&
    !actor.browserSession &&
    !actor.delegation &&
    pluginSessionPolicy(actor) === local
  );
}

// Discovery describes what the caller can author on this Host. A local system
// entry still needs its own reviewed generation and caller grant to run.
export function pluginSupportForActor(support: PluginSupport, actor?: PluginActor): PluginSupport {
  if (!actor || pluginSessionPolicy(actor) === unverified) return storePluginSupport(support);
  const operator = actor.id === "local-operator" && actor.kind === "operator" && !actor.readOnly;
  const capabilities = support.capabilities.filter((cap) =>
    cap === "host.full"
      ? pluginSessionPolicy(actor) === local && !actor.upstream && withinPluginScope(actor, cap)
      : hasPluginCapability(actor, cap),
  );
  const entries = support.entries.filter((kind) => {
    if (kind === "host") return capabilities.includes("host.full");
    if (kind === "toolRef")
      return (
        capabilities.includes("tool.invoke") ||
        capabilities.includes("connector.call") ||
        capabilities.includes("network.request") ||
        capabilities.some(isPluginMeasurement)
      );
    return true;
  });
  const features = support.features.filter((feature) => {
    switch (feature) {
      case "private-directory":
        return canUsePluginDirectory(actor);
      case "personal-github":
      case "schedule-success-v1":
      case "turn-end-v1":
        return operator;
      case "github-draft":
        return capabilities.includes("git.pr.draft");
      case "github-push":
        return capabilities.includes("git.push");
      case "model-review":
      case "provider-reviews":
        return capabilities.includes("model.request");
      case "pi-review":
        return capabilities.includes("agent.delegate");
      case "staged-test":
      case "staged-modules":
        return capabilities.includes("task.run");
      case "staged-selection":
        return capabilities.includes("workspace.files.read");
      case "patch-review":
        return capabilities.includes("workspace.patch.apply");
      case "private-state":
      case "stable-state-keys":
        return capabilities.includes("state.read");
      default:
        return true;
    }
  });
  return { ...support, capabilities, entries, features };
}

/** A repair hint belongs only to the operator who can manage this Host. */
export function canSeeBunRepair(actor: PluginActor) {
  return (
    pluginSessionPolicy(actor) === local &&
    actor.id === "local-operator" &&
    actor.kind === "operator" &&
    !actor.readOnly &&
    !actor.upstream &&
    !actor.delegation &&
    !actor.delegated &&
    withinPluginScope(actor, "host.full")
  );
}

/** The distribution policy is the first, immutable ceiling for every bridge. */
export function pluginChannelSupports(actor: PluginActor, capability: PluginCapability) {
  const policy = pluginSessionPolicy(actor);
  if (capability === "git.push" || isPluginMeasurement(capability))
    return (
      policy === local &&
      actor.kind === "operator" &&
      actor.id === "local-operator" &&
      !actor.upstream &&
      !actor.delegation &&
      !actor.delegated &&
      !actor.readOnly &&
      local.capabilities.includes(capability)
    );
  // A paired device does not carry a distribution attestation for the Agent
  // process running on this Host. Even an explicitly shared device panel
  // stays within the built-in ranking's read-only capability ceiling.
  return policy.capabilities.includes(capability) && (policy.distributionId !== "unknown" || !!pluginDevice(actor));
}
/** Held by the originating view only. No file, repository or executable can be supplied at confirmation. */
export interface PluginStagePlan {
  branch: string;
  head: string | null;
  version: string;
  apply: (check: () => void, signal: AbortSignal) => Promise<void>;
}

export interface PluginOptions {
  /** Only script-capable entries supply this loader. Install qualified adapters atomically. */
  prepareRuntime?: (lifetime: AbortSignal) => Promise<void>;
  repo: CommandStore;
  hostId: string;
  dataEpoch: string;
  resolve: (actorId: string, workspace: string) => PluginActor | null;
  isolateTurnHook?: (task: () => void) => void;
  scheduling?: Pick<import("../scheduling/ports.ts").SchedulingStore, "schedule" | "run">;
  watchAgent: (agentId: string, check: () => void) => () => void;
  companionAccess?: (id: string, workspace: string) => { readOnly: boolean } | null;
  watchDevice?: (grantId: string, stop: () => void) => () => void;
  panelDevices?: (workspace: string) => { id: string; name: string }[];
  watchBrowser?: (sessionHash: string, stop: () => void) => () => void;
  gitStage?: true;
  applySelectedEdit?: (
    workspace: string,
    patch: import("@ramulus/core").PluginPatch,
    diff: boolean,
    check: () => void,
    signal: AbortSignal,
    offerStage?: boolean,
  ) => Promise<void | PluginStagePlan>;
  personalGithub?: import("./sync-port.ts").PersonalGithub;
  directory?: import("./directory-port.ts").PluginDirectory;
  registry?: import("./registry-port.ts").SourceRegistry | undefined;
  readGithub?: import("./source-transfers.ts").ReadPluginGithub;
  verifySource?: (bundle: import("@ramulus/core").PluginSourceBundle) => void;
  readSelectedFile?: import("./scripts.ts").ReadSelectedFile;
  models?: import("./model-review.ts").ModelConnector;
  pulls?: import("./pulls.ts").DraftConnector;
  readChanges: (workspace: string, signal: AbortSignal) => Promise<readonly ChangedFile[]>;
  build: PluginBuilder;
  scripts?: import("./scripts.ts").PluginScriptRuntime;
  trusted?: import("./trusted-runtime.ts").TrustedRuntime;
  pluginBunRepair?: "desktop" | "self-managed";
  operations?: import("./operations.ts").RegisteredOperations;
  measurements?: import("./operations.ts").PluginMeasurements;
  fileOps?: import("./ports.ts").PluginFileOperations;
  workspaceRoot?: (id: string) => string;
  recoveryWarning?: () => void;
  now?: () => number;
}

export function reject(code: string): never {
  throw new CommandError(code, "Plugin request could not be completed");
}

export class PluginContext {
  readonly options: PluginOptions;
  readonly repo: CommandStore;
  readonly now: () => number;
  readonly #listeners = new Set<(workspace: string) => void>();
  readonly #firstActivity = new Set<() => void>();
  readonly #lifetime = new AbortController();
  #qualification: Promise<void> | undefined;
  #retryQualificationAt = 0;
  constructor(options: PluginOptions) {
    this.options = options;
    this.repo = options.repo;
    this.now = options.now ?? Date.now;
  }
  watchBrowser(hash: string, stop: () => void) {
    if (this.options.watchBrowser) return this.options.watchBrowser(hash, stop);
    stop();
    return () => {};
  }
  watchSource(actor: PluginActor, workspace: string, stop: () => void) {
    const grant = pluginDevice(actor);
    const active = () => this.options.resolve(actor.authority ?? actor.id, workspace)?.session === actor.session;
    const checks: Array<() => void> = [];
    const check = () => {
      try {
        if (active()) return;
      } catch {
        /* Failure to re-establish authority retires the lease. */
      }
      stop();
    };
    if (actor.kind === "agent") {
      for (const id of [actor.authority ?? actor.id, ...(actor.upstream ?? [])])
        checks.push(this.options.watchAgent(id.startsWith("agent:") ? id.slice(6) : id, check));
    }
    if (actor.browserSession) checks.push(this.watchBrowser(actor.browserSession, stop));
    if (grant) {
      if (this.options.watchDevice) checks.push(this.options.watchDevice(grant, stop));
      else stop();
    }
    return {
      active,
      close: () => {
        for (const unwatch of checks.splice(0)) unwatch();
      },
    };
  }

  safety(workspace: string) {
    const value = this.repo.plugins.record(workspace, "safety", "workspace")?.data as
      | { enabled: boolean; revision: number }
      | undefined;
    return value ?? { enabled: false, revision: 0 };
  }
  actor(id: string, workspace: string, mode: "read" | "edit" | "approve" | "builtin" = "read") {
    const actor = this.options.resolve(id, workspace);
    if (
      !actor ||
      (actor.authority ?? actor.id) !== id ||
      (workspace === PLUGIN_HOME && (actor.kind !== "operator" || !!pluginDevice(actor))) ||
      !actor.session ||
      (!!actor.upstream && !actor.delegation) ||
      (!pluginDevice(actor) && pluginSessionPolicy(actor).distributionId === "unknown") ||
      (mode !== "builtin" && !!pluginDevice(actor)) ||
      (mode !== "read" && mode !== "builtin" && actor.readOnly) ||
      (mode === "approve" && actor.kind !== "operator")
    )
      reject("permission_denied");
    return actor;
  }
  authorize(id: string, cmd: PluginCommand) {
    // A catalog address is never a filesystem root or a source of runtime authority.
    if (cmd.workspaceId === PLUGIN_HOME) {
      switch (cmd.type) {
        case "plugin.safeMode":
        case "plugin.enable":
        case "plugin.disable":
        case "plugin.pin":
        case "plugin.rollback":
        case "plugin.data.delete":
        case "plugin.uninstall":
        case "plugin.draft.create":
        case "plugin.draft.delete":
        case "plugin.draft.cancel":
        case "plugin.draft.retry":
        case "plugin.draft.import":
        case "plugin.draft.fork":
        case "plugin.draft.checkpoint":
        case "plugin.preview.stop":
        case "plugin.input": // The run must be a sample owned by this catalog context.
        case "plugin.sync":
        case "plugin.keep":
        case "plugin.propose":
        case "plugin.prepare":
        case "plugin.activate":
          break;
        case "plugin.preview.start":
          if (cmd.mode !== "sample") reject("permission_denied");
          break;
        default:
          reject("permission_denied");
      }
    }
    switch (cmd.type) {
      case "plugin.selection":
      case "plugin.invoke":
      case "plugin.input":
      case "plugin.view.release":
      case "plugin.cancel":
      case "plugin.preview.stop": {
        const actor = this.actor(id, cmd.workspaceId, "builtin");
        if (pluginDevice(actor) && !storePluginRequest(cmd) && !(actor.kind === "device" && devicePanelRequest(cmd)))
          reject("permission_denied");
        return actor;
      }
      case "plugin.draft.fork":
        return this.actor(id, cmd.workspaceId, cmd.installed ? "approve" : "edit");
      case "plugin.draft.create":
      case "plugin.draft.cancel":
      case "plugin.draft.retry":
      case "plugin.draft.checkpoint":
      case "plugin.propose":
        return this.actor(id, cmd.workspaceId, "edit");
      case "plugin.preview.start":
        return this.actor(id, cmd.workspaceId, cmd.mode === "read" || cmd.resumeRunId ? "approve" : "edit");
      default:
        return this.actor(id, cmd.workspaceId, "approve");
    }
  }
  // The owner and local operator can follow an Agent's work. A second Agent never inherits that access.
  mayInspect(actor: PluginActor, owner: string) {
    return actor.id === owner || (actor.kind === "operator" && owner.startsWith("agent:"));
  }
  conversationInWorkspace(id: string, workspace: string) {
    const agent = this.repo.agent(id);
    return agent ? agent.workspaceId === workspace : !!this.options.companionAccess?.(id, workspace);
  }
  conversationOwner(actor: PluginActor, workspace: string, agentId: string) {
    if (actor.kind !== "operator" || !this.conversationInWorkspace(agentId, workspace)) reject("not_found");
    return `agent:${agentId}`;
  }
  /** Only the individual draft selected at uninstall may outlive its conversation.
   * Never use this exception to enumerate an Agent's activity or other drafts. */
  mayOpenDraft(
    actor: PluginActor,
    workspace: string,
    id: string,
    owner: string,
    options: { installation?: PluginPackage; compiled?: boolean } = {},
  ) {
    if (!this.mayInspect(actor, owner)) return false;
    if (actor.kind !== "operator" || !owner.startsWith("agent:")) return this.mayReadDraft(actor, workspace, id);
    const scope = this.repo.plugins.record(workspace, "draftScope", id);
    if (scope) {
      if (scope.owner !== owner) return false;
      // A delegated turn has a digest, a private editing copy has a sender.
      // Validate both before allowing a keep-data decision or replaying it.
      if (typeof scope.data === "string") {
        if (!PluginDigest.safeParse(scope.data).success) return false;
      } else {
        const copy = scope.data as DraftCopyScope | null;
        if (copy?.operator !== actor.id || !PluginEditReference.safeParse(copy.original).success) return false;
      }
    }
    const author = owner.slice("agent:".length);
    const agent = this.repo.agent(author);
    const companion = !agent && this.options.companionAccess && this.repo.companion(author);
    if (agent || companion) {
      // A verified build can be tried or proposed at the Host catalog.
      // This does not grant the catalog the conversation's source or index.
      const allowed =
        (workspace === PLUGIN_HOME && options.compiled === true) ||
        (agent ? agent.workspaceId === workspace : !!this.options.companionAccess?.(author, workspace));
      return allowed && this.mayReadDraft(actor, workspace, id, scope);
    }
    if (actor.readOnly || actor.upstream || pluginDevice(actor)) return false;
    const pkg =
      options.installation ??
      (this.repo.plugins.record(workspace, "installation", id)?.data as PluginPackage | undefined);
    const recovery = pkg?.retainedDraft;
    if (
      !pkg ||
      !recovery ||
      recovery.owner !== owner ||
      recovery.operator !== actor.id ||
      pkg.installation.installationId !== id ||
      pkg.installation.origin !== "private" ||
      !pkg.subjects.includes(actor.id) ||
      (pkg.installation.status === "removed" && !this.repo.plugins.totalDataBytes(id))
    )
      return false;
    return true;
  }
  mayReadDraft(
    actor: PluginActor,
    workspace: string,
    id: string,
    scope: Pick<PluginRecord, "data" | "owner"> | null = this.repo.plugins.record(workspace, "draftScope", id),
  ) {
    // A private copy stays in the conversation authorized by its sender.
    // Ordinary delegated drafts use the delegation digest as before.
    if (scope && typeof scope.data === "object") {
      const copy = scope.data as DraftCopyScope | null;
      if (!copy?.original || copy.original.workspaceId !== workspace) return false;
      if (actor.kind === "operator") return actor.id === copy.operator;
      if (actor.kind !== "agent" || actor.id !== scope.owner || actor.upstream || pluginDevice(actor) || actor.readOnly)
        return false;
      const sender = actor.browserSession ? `browser:${actor.browserSession}` : "local-operator";
      return sender === copy.operator && this.repo.agent(actor.id.slice(6))?.workspaceId === workspace;
    }
    if (actor.kind !== "agent") return true;
    if (!actor.upstream) return !scope;
    return !!actor.delegation && scope?.owner === actor.id && scope.data === actor.delegation;
  }
  copyOperator(workspace: string, id: string) {
    const scope = this.repo.plugins.record(workspace, "draftScope", id)?.data;
    if (!scope || typeof scope !== "object") return;
    const copy = scope as DraftCopyScope;
    if (!copy.operator || copy.original?.workspaceId !== workspace) reject("not_found");
    return copy.operator;
  }
  notify(
    owner: string,
    update: PluginUpdate,
    global = update.type === "plugin.installation.changed" || update.type === "plugin.draft.changed",
    copyOperator?: string,
  ) {
    // Address the durable event itself. Replaying it after deletion must
    // never depend on a draft scope that no longer exists.
    if (owner.startsWith("agent:")) {
      const { workspaceId, resourceId, type } = update;
      if (type === "plugin.draft.changed" || type === "plugin.preview.ready")
        copyOperator = this.copyOperator(workspaceId, resourceId);
      else if (type === "plugin.run.changed" || (type === "plugin.access.changed" && resourceId.startsWith("prun-"))) {
        const scope = this.repo.plugins.record(workspaceId, "runScope", resourceId)?.data;
        if (typeof scope === "string") copyOperator = scope;
      }
    }
    if (copyOperator) global = false;
    // A later turn needs only a cache invalidation when the copy disappears.
    const personal =
      copyOperator && update.type === "plugin.access.changed" && update.resourceId === "workspace"
        ? { ...update, revision: 0, commandId: undefined }
        : update;
    this.repo.plugins.notify(owner, personal, global);
    if (owner.startsWith("agent:")) this.repo.plugins.notify(copyOperator ?? "operators:agents", update, global);
    this.repo.afterCommit(() => {
      if (
        owner.startsWith("agent:") &&
        update.type === "plugin.draft.changed" &&
        this.#firstActivity.size &&
        this.repo.plugins.hasAgentActivity()
      ) {
        const waiting = [...this.#firstActivity];
        this.#firstActivity.clear();
        for (const announce of waiting) announce();
      }
      for (const listener of this.#listeners) listener(global ? PLUGIN_HOME : update.workspaceId);
    });
  }
  watchFirstActivity(announce: (active: boolean) => void) {
    if (this.repo.plugins.hasAgentActivity()) {
      announce(true);
      return () => {};
    }
    const changed = () => announce(true);
    this.#firstActivity.add(changed);
    announce(false);
    return () => {
      this.#firstActivity.delete(changed);
    };
  }
  get subscriptions() {
    return this.#listeners.size;
  }
  // A tab or a superseded draft may stop waiting. Only Host shutdown
  // cancels the shared probe. A failed check stays closed until a new
  // request after the cooldown passes every check.
  prepareRuntime() {
    const prepare = this.options.prepareRuntime;
    if (!prepare || this.options.scripts || this.#lifetime.signal.aborted) return;
    // Draft builds distinguish a failed probe from a Host with no probe.
    if (this.now() < this.#retryQualificationAt) return Promise.resolve();
    this.#qualification ??= prepare(this.#lifetime.signal).finally(() => {
      this.#qualification = undefined;
      if (!this.options.scripts) this.#retryQualificationAt = this.now() + 30_000;
    });
    return this.#qualification;
  }
  close() {
    this.#lifetime.abort();
    this.#listeners.clear();
    this.#firstActivity.clear();
  }
  subscribe(listener: (workspace: string) => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  changes(actorId: string, workspace: string, since: number) {
    return this.changesFor(this.actor(actorId, workspace, "builtin"), workspace, since);
  }
  changesFor(actor: PluginActor, workspace: string, since: number) {
    const changes = this.repo.plugins.changes(workspace, actor.id, since, actor.kind === "operator");
    return pluginDevice(actor) ? storePluginChanges(changes) : changes;
  }
}
