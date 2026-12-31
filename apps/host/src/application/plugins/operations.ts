import {
  acceptsOperationResult,
  isPluginMeasurement,
  type PluginAction,
  type PluginCommand,
  PluginMeasurementReview,
  type PluginOperation,
  type PluginOperationReview,
  pluginOperationCapability,
  pluginOperationOutput,
} from "@ramulus/core";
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
  readonly publicReads?: boolean;
  lookup(directory: string, id: string): PluginOperation | undefined;
  run(directory: string, id: string, signal: AbortSignal, dispatch: () => void): Promise<boolean | number | string>;
}

export type MeasurementTarget = {
  kind: "browser" | "window";
  label: string;
  targetId: string;
  /** Internal identity of this live document or focused window. */
  revision: string;
};
export interface PluginMeasurements {
  available(kind: MeasurementTarget["kind"]): boolean;
  targets(workspace: string, kind: MeasurementTarget["kind"], signal: AbortSignal): Promise<MeasurementTarget[]>;
  measure(
    workspace: string,
    target: MeasurementTarget,
    dimension: "width" | "height",
    signal: AbortSignal,
    check: () => void,
  ): Promise<number>;
}

type Approval = {
  binding: string;
  issuedAt: number;
  expiresAt: number;
  measure?: { target: MeasurementTarget; group: Set<string> };
};

export class OperationReviews {
  readonly #ctx: PluginContext;
  readonly #approvals = new Map<string, Approval>();
  constructor(ctx: PluginContext) {
    this.#ctx = ctx;
  }

  #scope(actor: PluginActor, pkg: PluginPackage, action: PluginAction) {
    const { workspaceId, installationId, generation, digest, status, actions } = pkg.installation;
    const { hostId, dataEpoch, operations, workspaceRoot, measurements } = this.#ctx.options;
    const policy = this.#ctx.safety(workspaceId);
    const entry = action.entries[0];
    const capability = action.uses[0];
    if (
      !workspaceRoot ||
      entry?.kind !== "toolRef" ||
      !capability ||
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
    const digestScope = (resource: unknown) =>
      digestOf(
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
          resource,
        ]),
      );
    if (isPluginMeasurement(capability)) {
      const kind = capability === "browser.session" ? "browser" : "window";
      if (!measurements?.available(kind) || (id !== "width" && id !== "height") || action.output.kind !== "number")
        return;
      return { kind, dimension: id, binding: digestScope(kind), workspaceId, measurements } as const;
    }
    if (!operations) return;
    const target = operations.lookup(directory, id);
    if (
      !target ||
      pluginOperationCapability(target) !== capability ||
      action.output.kind !== pluginOperationOutput(target)
    )
      return;
    return { kind: "registered", directory, target, id, binding: digestScope(target) } as const;
  }

  review(actor: PluginActor, pkg: PluginPackage, action: PluginAction): PluginOperationReview | undefined {
    const capability = action.uses[0];
    if (!capability) reject("permission_denied");
    requirePluginCapability(actor, capability);
    const scope = this.#scope(actor, pkg, action);
    if (scope?.kind !== "registered") return;
    const issuedAt = this.#ctx.now();
    const expiresAt = issuedAt + 120000;
    const handle = this.#remember({ binding: scope.binding, issuedAt, expiresAt });
    return { handle, expiresAt, directory: scope.directory, target: scope.target };
  }

  // Target lists are populated only by an explicit local request. Never
  // enumerate windows during discovery, authoring, preview, or reconnect.
  async measureTargets(
    resolve: () => { actor: PluginActor; pkg: PluginPackage; action: PluginAction },
    cancel: AbortSignal,
  ) {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(3000)]);
    const scope = () => {
      signal.throwIfAborted();
      const { actor, pkg, action } = resolve();
      const value = this.#scope(actor, pkg, action);
      if (!value || value.kind === "registered") reject("permission_denied");
      return value;
    };
    const initial = scope();
    const targets = await initial.measurements.targets(initial.workspaceId, initial.kind, signal);
    if (scope().binding !== initial.binding) reject("scope_changed");
    const issuedAt = this.#ctx.now();
    const expiresAt = issuedAt + 30000;
    const group = new Set<string>();
    const seen = new Set<string>();
    const offers: PluginMeasurementReview[] = [];
    for (const { kind, label, targetId, revision } of targets.slice(0, 16)) {
      if (kind !== initial.kind || !revision || seen.has(targetId)) continue;
      const handle = newId("pmeasure");
      const offer = PluginMeasurementReview.safeParse({
        kind,
        label,
        targetId,
        handle,
        expiresAt,
        dimension: initial.dimension,
      });
      if (!offer.success) continue;
      seen.add(targetId);
      group.add(handle);
      this.#remember(
        {
          binding: initial.binding,
          issuedAt,
          expiresAt,
          measure: { target: { kind, label, targetId, revision }, group },
        },
        handle,
      );
      offers.push(offer.data);
    }
    return offers;
  }

  #remember(approval: Approval, handle = newId("poperation")) {
    const { issuedAt } = approval;
    for (const [key, existing] of this.#approvals) {
      if (existing.issuedAt > issuedAt || existing.expiresAt <= issuedAt) this.#approvals.delete(key);
    }
    const oldest = this.#approvals.keys().next().value;
    if (this.#approvals.size >= 128 && oldest) this.#approvals.delete(oldest);
    this.#approvals.set(handle, approval);
    return handle;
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
    this.#ctx.repo.afterCommit(() => {
      // A choice grants one observation, even when several sites were offered.
      for (const handle of approval.measure?.group ?? [cmd.handle]) this.#approvals.delete(handle);
    });
    return approval;
  }

  async run(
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
    const scope = check();
    if (scope.kind !== "registered") {
      const target = approval.measure?.target;
      if (!target || target.kind !== scope.kind) reject("consent_expired");
      const lifetime = AbortSignal.any([
        signal,
        AbortSignal.timeout(Math.min(3000, Math.max(0, approval.expiresAt - this.#ctx.now()))),
      ]);
      const verify = () => {
        lifetime.throwIfAborted();
        check();
      };
      verify();
      const value = await scope.measurements.measure(scope.workspaceId, target, scope.dimension, lifetime, verify);
      verify();
      if (!Number.isSafeInteger(value) || value < 1 || value > 65535) reject("incompatible_contract");
      return value;
    }
    const { id, directory, target } = scope;
    const operations = this.#ctx.options.operations;
    if (!operations) reject("isolation_unavailable");
    const result = await operations.run(directory, id, signal, () => {
      check();
      dispatch();
    });
    check();
    if (!acceptsOperationResult(target, result)) reject("incompatible_contract");
    return result;
  }
}
export type OperationApproval = ReturnType<OperationReviews["accept"]>;
