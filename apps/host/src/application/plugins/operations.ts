import type { PluginAction, PluginCommand, PluginOperation, PluginOperationReview } from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { digestOf } from "./build.ts";
import type { PluginPackage } from "./catalog.ts";
import {
  hasPluginCapability,
  type PluginActor,
  type PluginContext,
  pluginDevice,
  reject,
  requirePluginCapability,
} from "./context.ts";

export interface RegisteredOperations {
  lookup(directory: string, id: string): PluginOperation | undefined;
  run(directory: string, id: string, signal: AbortSignal, dispatch: () => void): Promise<boolean>;
}

type Scope = { directory: string; target: PluginOperation; id: string; binding: string };
type Approval = { binding: string; issuedAt: number; expiresAt: number };

export class OperationReviews {
  readonly #ctx: PluginContext;
  readonly #approvals = new Map<string, Approval>();
  constructor(ctx: PluginContext) {
    this.#ctx = ctx;
  }

  #scope(actor: PluginActor, pkg: PluginPackage, action: PluginAction): Scope | undefined {
    const { workspaceId, installationId, generation, digest, status, actions } = pkg.installation;
    const { hostId, dataEpoch, operations, workspaceRoot } = this.#ctx.options;
    const policy = this.#ctx.safety(workspaceId);
    const entry = action.entries[0];
    const capability = action.uses[0];
    if (
      !operations ||
      !workspaceRoot ||
      entry?.kind !== "toolRef" ||
      (capability !== "tool.invoke" && capability !== "connector.call") ||
      actor.id !== "local-operator" ||
      actor.kind !== "operator" ||
      actor.readOnly ||
      actor.browserSession ||
      pluginDevice(actor) ||
      actor.upstream ||
      policy.enabled ||
      status !== "active" ||
      !actions.includes(action.id) ||
      !pkg.subjects.includes(actor.id) ||
      !hasPluginCapability(actor, capability)
    )
      return;
    const directory = workspaceRoot(workspaceId);
    const id = entry.opRef;
    const target = operations.lookup(directory, id);
    if (!target || (target.kind === "program") !== (capability === "tool.invoke")) return;
    const binding = digestOf(
      JSON.stringify([
        hostId,
        dataEpoch,
        actor.session,
        workspaceId,
        directory,
        installationId,
        generation,
        digest,
        policy.revision,
        action.id,
        capability,
        id,
        target,
      ]),
    );
    return { directory, target, id, binding };
  }

  review(actor: PluginActor, pkg: PluginPackage, action: PluginAction): PluginOperationReview | undefined {
    const capability = action.uses[0];
    if (!capability) reject("permission_denied");
    requirePluginCapability(actor, capability);
    const scope = this.#scope(actor, pkg, action);
    if (!scope) return;
    const issuedAt = this.#ctx.now();
    const expiresAt = issuedAt + 120000;
    for (const [key, existing] of this.#approvals) {
      if (existing.issuedAt > issuedAt || existing.expiresAt <= issuedAt) this.#approvals.delete(key);
    }
    const oldest = this.#approvals.keys().next().value;
    if (this.#approvals.size >= 128 && oldest) this.#approvals.delete(oldest);
    const handle = newId("poperation");
    this.#approvals.set(handle, { binding: scope.binding, issuedAt, expiresAt });
    return { handle, expiresAt, directory: scope.directory, target: scope.target };
  }

  accept(
    actor: PluginActor,
    pkg: PluginPackage,
    action: PluginAction,
    cmd: Extract<PluginCommand, { type: "plugin.operation.run" }>,
  ) {
    const scope = this.#scope(actor, pkg, action);
    if (!scope) reject("permission_denied");
    const approval = this.#approvals.get(cmd.handle);
    const now = this.#ctx.now();
    if (
      !approval ||
      approval.binding !== scope.binding ||
      approval.issuedAt > now ||
      approval.expiresAt <= now ||
      cmd.digest !== pkg.installation.digest ||
      cmd.expectedGeneration !== pkg.installation.generation
    )
      reject("consent_expired");
    this.#ctx.repo.afterCommit(() => this.#approvals.delete(cmd.handle));
    return approval;
  }

  run(
    actor: () => PluginActor,
    pkg: PluginPackage,
    action: PluginAction,
    approval: Approval,
    signal: AbortSignal,
    dispatch: () => void,
  ) {
    const check = () => {
      signal.throwIfAborted();
      const scope = this.#scope(actor(), pkg, action);
      const now = this.#ctx.now();
      if (!scope || scope.binding !== approval.binding || approval.issuedAt > now || now >= approval.expiresAt)
        reject("consent_expired");
      return scope;
    };
    const { id, directory } = check();
    const operations = this.#ctx.options.operations;
    if (!operations) reject("isolation_unavailable");
    return operations.run(directory, id, signal, () => {
      check();
      dispatch();
    });
  }
}
export type OperationApproval = ReturnType<OperationReviews["accept"]>;
