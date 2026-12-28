import {
  type ChangedFile,
  type PluginCapability,
  type PluginCommand,
  pluginRuntimePolicy,
  storePluginChanges,
  storePluginRequest,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { PluginBuilder } from "./build.ts";
import type { PluginUpdate } from "./ports.ts";

export type PluginActor = {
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
const local = pluginRuntimePolicy("cli");
const web = pluginRuntimePolicy("web");
const unverified = pluginRuntimePolicy("unknown");

/** Called only on actors resolved against live credentials by the Host.
 * CLI and local operator share credentials, so neither proves a desktop build. */
export function pluginSessionPolicy(actor: PluginActor) {
  if (!actor.session || pluginDevice(actor)) return unverified;
  if (actor.kind === "operator") {
    if (actor.id === "local-operator") return local;
    if (actor.id.startsWith("browser:")) return web;
  }
  if (actor.kind === "agent" && actor.id.startsWith("agent:")) return actor.channel === "web" ? web : local;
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
  if (actor.capabilities && !actor.capabilities.includes(capability)) reject("permission_denied");
  if (actor.delegated && !actor.delegated.includes(capability)) reject("permission_denied");
  return capability;
}

/**
 * Non-throwing form for discovery and projection paths. Runtime effects must
 * still call `requirePluginCapability` at the point of use. Keeping this
 * predicate beside the throwing helper prevents discovery from accidentally
 * applying a different intersection of channel, principal and delegation.
 */
export function hasPluginCapability(actor: PluginActor, capability: PluginCapability) {
  if (!actor.session) return false;
  return (
    pluginChannelSupports(actor, capability) &&
    (!actor.capabilities || actor.capabilities.includes(capability)) &&
    (!actor.delegated || actor.delegated.includes(capability))
  );
}

/** The distribution policy is the first, immutable ceiling for every bridge. */
export function pluginChannelSupports(actor: PluginActor, capability: PluginCapability) {
  const policy = pluginSessionPolicy(actor);
  // A paired device does not carry a distribution attestation for the Agent
  // process running on this Host. It may still use the explicitly shipped
  // read-only builtin action. Private scripts and host tools remain denied by
  // the unknown policy's capability set.
  return policy.capabilities.includes(capability) && (policy.distributionId !== "unknown" || !!pluginDevice(actor));
}
export interface PluginOptions {
  repo: CommandStore;
  hostId: string;
  dataEpoch: string;
  resolve: (actorId: string, workspace: string) => PluginActor | null;
  isolateTurnHook?: (task: () => void) => void;
  scheduling?: Pick<import("../scheduling/ports.ts").SchedulingStore, "schedule" | "run">;
  watchAgent: (agentId: string, check: () => void) => () => void;
  watchDevice?: (grantId: string, stop: () => void) => () => void;
  watchBrowser?: (sessionHash: string, stop: () => void) => () => void;
  applySelectedEdit?: (
    workspace: string,
    patch: import("@ramulus/core").PluginPatch,
    diff: boolean,
    check: () => void,
    signal: AbortSignal,
  ) => Promise<void>;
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
  operations?: import("./operations.ts").RegisteredOperations;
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
    const active = () => this.options.resolve(actor.id, workspace)?.session === actor.session;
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
      for (const id of [actor.id, ...(actor.upstream ?? [])])
        checks.push(this.options.watchAgent(id.slice("agent:".length), check));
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
      actor.id !== id ||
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
    switch (cmd.type) {
      case "plugin.selection":
      case "plugin.invoke":
      case "plugin.workspace.root.open":
      case "plugin.workspace.batch.preview":
      case "plugin.workspace.batch.apply":
      case "plugin.input":
      case "plugin.view.release":
      case "plugin.cancel":
      case "plugin.preview.stop": {
        const actor = this.actor(id, cmd.workspaceId, "builtin");
        if (pluginDevice(actor) && !storePluginRequest(cmd)) reject("permission_denied");
        return actor;
      }
      case "plugin.draft.create":
      case "plugin.draft.fork":
      case "plugin.draft.cancel":
      case "plugin.draft.retry":
      case "plugin.draft.checkpoint":
      case "plugin.propose":
        return this.actor(id, cmd.workspaceId, "edit");
      case "plugin.preview.start":
        return this.actor(id, cmd.workspaceId, cmd.mode === "read" ? "approve" : "edit");
      default:
        return this.actor(id, cmd.workspaceId, "approve");
    }
  }
  // The owner and local operator can follow an Agent's work. A second Agent never inherits that access.
  mayInspect(actor: PluginActor, owner: string) {
    return actor.id === owner || (actor.kind === "operator" && owner.startsWith("agent:"));
  }
  conversationOwner(actor: PluginActor, workspace: string, agentId: string) {
    if (actor.kind !== "operator" || this.repo.agent(agentId)?.workspaceId !== workspace) reject("not_found");
    return `agent:${agentId}`;
  }
  mayReadDraft(actor: PluginActor, workspace: string, id: string) {
    if (actor.kind !== "agent") return true;
    const scope = this.repo.plugins.record(workspace, "draftScope", id);
    if (!actor.upstream) return !scope;
    return !!actor.delegation && scope?.owner === actor.id && scope.data === actor.delegation;
  }
  notify(owner: string, update: PluginUpdate) {
    this.repo.plugins.notify(owner, update);
    if (owner.startsWith("agent:")) this.repo.plugins.notify("operators:agents", update);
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
      for (const listener of this.#listeners) listener(update.workspaceId);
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
  close() {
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
