import {
  acceptsPluginValue,
  type ChangedFile,
  isPluginTextAction,
  type PluginCommand,
  PluginFrame,
  type PluginModelInput,
  type PluginNode,
  type PluginPatch,
  type PluginPrivateState,
  type PluginProgress,
  type PluginPullRequest,
  type PluginRun,
  type PluginRunProgress,
  type PluginSelectionRequest,
  type PluginSystemAccess,
  type PluginTask,
  PluginTextResult,
  type PluginTextTrial,
  type PluginWorkspaceOperation,
  pluginCanonicalJson,
  pluginReviewMaxBytes,
  pluginSampleChanges,
  rankChanges,
  resolvePluginInput,
  validTestTarget,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import { type PluginAccess, PluginBroker } from "./access.ts";
import { sharedTools } from "./agent-tools.ts";
import { digestOf } from "./build.ts";
import { type PluginCatalogService, type PluginPackage, pluginAction } from "./catalog.ts";
import {
  hasPluginCapability,
  type PluginActor,
  type PluginContext,
  pluginChannelSupports,
  pluginDevice,
  reject,
} from "./context.ts";
import { type ModelApproval, ModelReviews } from "./model-review.ts";
import { type OperationApproval, OperationReviews } from "./operations.ts";
import { readPreferences, updatePreference } from "./preferences.ts";
import { commitPrivateState, loadPrivateState, type StateSnapshot } from "./private-state.ts";
import { DraftPulls, type PullApproval } from "./pulls.ts";
import { recentRuns, rememberRun, updateTrace } from "./recent.ts";
import { ScriptScheduler } from "./script-scheduler.ts";
import {
  bindScriptFrame,
  declaredCapabilities,
  loadProgram,
  primaryAction,
  programSource,
  ScriptBudgetError,
  type ScriptEvent,
  type SelectedFile,
  StagedTestError,
  sampleInput,
  selectsFile,
  syntheticFile,
  syntheticTree,
  type WorkspaceTreeSnapshot,
} from "./scripts.ts";
import { checkSystemTrust } from "./system-trust.ts";
import { StagedTests, siblingTest, type TestApproval, type TestSelection } from "./tasks.ts";
import { type ServiceLease, ServiceStopped } from "./trusted-runtime.ts";

type ReviewSlot = "modelApproval" | "pullApproval" | "testApproval";
type Drain = { since: number; generation: number; digest: string };
interface ActiveView {
  draining?: Drain;
  automation?: { authorizationId: string; expiresAt: number; check: () => void };
  lease?: { id: string; released: boolean };
  operation?: OperationApproval;
  modelApproval?: ModelApproval;
  reviews?: Partial<Record<ReviewSlot, symbol>>;
  pullApproval?: PullApproval;
  testApproval?: TestApproval;
  input: unknown;
  flags: Record<string, boolean>;
  state?: StateSnapshot;
  writes?: PluginPrivateState;
  bindings?: { slots: Map<string, string>; expected: string };
  paths?: ReadonlySet<string>;
  selected?: SelectedFile;
  selectedFiles?: readonly SelectedFile[];
  tree?: WorkspaceTreeSnapshot;
  workspacePlan?: PluginWorkspaceOperation[];
  reviewed?: TestSelection;
  issuedAt: number;
  owner: string;
  viewer?: { id: string; session: string };
  session: string;
  pkg: PluginPackage;
  files: readonly ChangedFile[];
  prefs: { staged?: boolean; includeTests?: boolean };
  preferenceRevisions?: Map<string, number>;
  preview: boolean;
  expires: number;
  run: PluginRun;
}

function expired(view: ActiveView, now: number) {
  return view.expires <= now || (view.draining?.since ?? view.issuedAt) > now;
}

export class PluginRuns {
  readonly #selections = new Map<
    string,
    {
      scope: string;
      expires: number;
      issuedAt: number;
      paths: ReadonlySet<string>;
      reviewed?: TestSelection;
      files?: readonly SelectedFile[];
    }
  >();
  readonly #sourceWatches = new Map<string, { device: boolean; close: () => void }>();
  readonly #ctx: PluginContext;
  readonly #catalog: PluginCatalogService;
  readonly #broker: PluginBroker;
  readonly #tests: StagedTests;
  readonly #scripts = new ScriptScheduler();
  readonly operations: OperationReviews;
  readonly #models: ModelReviews;
  readonly #pulls: DraftPulls;
  readonly #views = new Map<string, ActiveView>();
  #expiry: ReturnType<typeof setTimeout> | undefined;
  #deadline = Number.POSITIVE_INFINITY;
  #closed = false;
  #cleanup?: ReturnType<typeof setTimeout>;
  readonly #jobs = new Map<
    string,
    {
      controller: AbortController;
      view: ActiveView;
      progress?: PluginProgress;
      lastUpdate?: number;
      completion?: Promise<void>;
      userStopped?: boolean;
    }
  >();
  constructor(ctx: PluginContext, catalog: PluginCatalogService) {
    this.#ctx = ctx;
    this.#catalog = catalog;
    this.#broker = new PluginBroker(ctx.now);
    this.#tests = new StagedTests(ctx, this.#broker);
    this.#pulls = new DraftPulls(ctx, this.#broker);
    this.#models = new ModelReviews(ctx, this.#broker);
    this.operations = new OperationReviews(ctx);
  }

  #save(owner: string, run: PluginRun, commandId?: string, start?: { view: ActiveView; actor: PluginActor }) {
    // A dispatched system call may already have changed the machine. The
    // worker disappearing, or the caller leaving, cannot prove cancellation.
    if (run.systemCall && run.systemCall !== "stopped" && (run.status === "failed" || run.status === "cancelled"))
      run = { ...run, status: "outcome_unknown", diagnostic: { code: "outcome_unknown", retry: "none" } };
    const { workspaceId: workspace, runId: id, status } = run;
    // Frames and workspace paths live only in the bounded session view.
    const { frame: _frame, result: _result, suggestion: _suggestion, sampleInput: _sampleInput, ...metadata } = run;
    if (metadata.model?.status === "available") delete metadata.model;
    if (metadata.model?.status === "received")
      metadata.model = {
        status: "completed",
        requestDigest: metadata.model.requestDigest,
        ...(metadata.model.usage ? { usage: metadata.model.usage } : {}),
      };
    if (metadata.model?.status === "sending" && status === "cancelled")
      metadata.model = { status: "unknown", requestDigest: metadata.model.requestDigest };
    if (metadata.pull?.status === "available") delete metadata.pull;
    if (metadata.pull?.status === "created")
      metadata.pull = { status: "confirmed", number: Number(metadata.pull.url.split("/").pop()) };
    if (metadata.pull?.status === "submitting" && status === "cancelled") metadata.pull = { status: "unknown" };
    if (metadata.task?.status === "available") delete metadata.task;
    else if (
      metadata.task &&
      (status === "cancelled" || status === "failed") &&
      ["checking", "running", "rechecking"].includes(metadata.task.status)
    )
      metadata.task = { status: "stopped", snapshot: metadata.task.snapshot };
    // Running a later direct turn under the same Agent ID must never
    // expose an earlier device or delegated run, even after its view expires.
    if (start?.actor.kind === "agent" && (start.actor.upstream || start.actor.deviceGrant)) {
      this.#ctx.repo.plugins.saveRecord({ workspace, owner, kind: "runScope", id, data: true }, true);
    }
    this.#ctx.repo.plugins.saveRun(
      { kind: "run", workspace, id, owner, data: metadata },
      this.#ctx.now(),
      start
        ? {
            at: start.view.issuedAt,
            actor: start.actor.kind,
            digest: start.view.pkg.installation.digest,
            preview: start.view.preview,
            capabilities: declaredCapabilities(pluginAction(start.view.pkg, run.actionId)),
            ...(commandId ? { commandId } : {}),
          }
        : undefined,
    );
    if (
      !start &&
      status === "running" &&
      commandId &&
      (run.model?.status === "sending" ||
        run.pull?.status === "submitting" ||
        run.task?.status === "checking" ||
        run.patchStatus === "applying")
    )
      updateTrace(this.#ctx.repo.plugins, owner, run, { effect: commandId });
    else if (
      !start &&
      (status === "outcome_unknown" || status === "succeeded" || status === "failed" || status === "cancelled")
    )
      updateTrace(this.#ctx.repo.plugins, owner, run, { at: this.#ctx.now() });
    this.#ctx.notify(owner, {
      type: "plugin.run.changed",
      resourceId: id,
      workspaceId: workspace,
      revision: run.frame?.revision ?? 0,
      status,
      ...(commandId ? { commandId } : {}),
    });
  }

  #valid(view: ActiveView) {
    view.automation?.check();
    const source = this.#ctx.actor(view.viewer?.id ?? view.owner, view.run.workspaceId, "builtin");
    const actor: PluginActor = view.automation
      ? { ...source, readOnly: true, delegated: ["workspace.changes.read"] }
      : source;
    if (actor.session !== (view.viewer?.session ?? view.session) || expired(view, this.#ctx.now()))
      reject("scope_changed");
    if (view.viewer && (!view.preview || view.run.mode !== "sample" || !this.#ctx.mayInspect(actor, view.owner)))
      reject("permission_denied");
    if (view.run.mode === "read") {
      const required = pluginAction(view.pkg, view.run.actionId).uses;
      if (
        required.some((cap) => cap !== "host.full" && !hasPluginCapability(actor, cap)) ||
        (required.includes("workspace.directory.read") && (actor.kind !== "operator" || actor.readOnly)) ||
        ((view.preview || selectsFile(required) || required.includes("state.read")) &&
          (actor.kind !== "operator" || actor.readOnly))
      )
        reject("permission_denied");
    }
    if (view.preview) this.#catalog.guard(actor, view.pkg);
    else {
      const pkg = this.#catalog.lookupAction(actor, view.run.workspaceId, view.run.installationId, view.run.actionId);
      this.#catalog.guard(actor, pkg);
      const { installation } = pkg;
      if (
        installation.status !== "active" ||
        installation.generation !== (view.draining?.generation ?? view.run.generation) ||
        installation.digest !== (view.draining?.digest ?? view.pkg.installation.digest)
      )
        reject("generation_conflict");
      // An old result depends on both the original release and today's grant.
      // A safety update can withdraw just the old digest.
      if (view.draining) this.#catalog.guard(actor, view.pkg);
    }
    return actor;
  }

  #render(view: ActiveView): PluginRun {
    const { run, files, pkg } = view;
    const action = pluginAction(pkg, run.actionId);
    if (pkg.builtin !== "changes-ranking" || pkg.installation.origin !== "builtin") reject("incompatible_contract");
    const count = pkg.installation.origin === "builtin" && run.actionId === "count";
    if (files.length > 1000) reject("quota_exceeded");
    if (count)
      return {
        ...run,
        status: "succeeded",
        result: { total: files.filter((f) => !view.prefs.staged || f.area === "staged").length },
      };
    const result = rankChanges(files, view.prefs.includeTests);
    if (!acceptsPluginValue(action.output, result)) reject("quota_exceeded");
    // Background results never issue interactive callbacks.
    if (view.automation) return { ...run, status: "succeeded", result };
    const children: PluginNode[] = [
      {
        kind: "toggle",
        key: "includeTests",
        label: "plugins.includeTests",
        event: newId("pe"),
        checked: view.prefs.includeTests === true,
      },
    ];
    const max = Math.max(1, ...result.rows.map((row) => row.lines));
    for (const row of result.rows)
      children.push({
        kind: "meter",
        area: row.area,
        key: digestOf(JSON.stringify([row.area, row.path])),
        label: row.path,
        value: row.lines,
        max,
      });
    const frame = PluginFrame.parse({
      protocol: 1,
      instance: run.runId,
      generation: run.generation,
      revision: (run.frame?.revision ?? 0) + 1,
      root: { kind: "panel", key: "root", title: pkg.installation.title, children },
    });
    return { ...run, status: "succeeded", frame, result };
  }

  // Job handles live until commit. Another retirement in the same transaction
  // may already have settled a run, including the failure causing a rollback.
  #pendingJob(workspace: string, id: string) {
    if (!this.#jobs.has(id)) return;
    const row = this.#ctx.repo.plugins.record(workspace, "run", id);
    if (!row) return;
    const run = row.data as PluginRun;
    if (run.status === "queued" || run.status === "running" || run.status === "awaitingUser")
      return { owner: row.owner, run };
  }

  #endAccess(view: ActiveView, status: "expired" | "revoked") {
    const { workspaceId, runId, generation } = view.run;
    const pending = this.#pendingJob(workspaceId, runId);
    if (pending) this.#save(pending.owner, { ...pending.run, status: "cancelled" });
    this.#ctx.notify(view.owner, {
      type: "plugin.access.changed",
      workspaceId,
      resourceId: runId,
      revision: generation,
      status,
    });
    this.#ctx.repo.afterCommit(() => this.#stop(runId));
  }

  #expire(views: ActiveView[]) {
    if (!views.length) return;
    this.#ctx.repo.write(() => {
      for (const view of views) this.#endAccess(view, "expired");
    });
  }
  *#expiringViews() {
    yield* this.#views.values();
    for (const [id, job] of this.#jobs) {
      if (job.view.draining && !this.#views.has(id)) yield job.view;
    }
  }
  #scheduleExpiry(deadline: number) {
    if (this.#closed || deadline >= this.#deadline) return;
    clearTimeout(this.#expiry);
    this.#deadline = deadline;
    this.#expiry = setTimeout(
      () => {
        this.#deadline = Number.POSITIVE_INFINITY;
        if (this.#closed) return;
        const now = this.#ctx.now();
        let next = Number.POSITIVE_INFINITY;
        for (const [id, item] of this.#selections) {
          if (item.expires <= now || item.issuedAt > now) this.#dropSelection(id);
          else next = Math.min(next, item.expires);
        }
        const expiredViews: ActiveView[] = [];
        for (const view of this.#expiringViews()) {
          if (expired(view, now)) expiredViews.push(view);
          else next = Math.min(next, view.expires);
        }
        this.#scheduleExpiry(next);
        this.#expire(expiredViews);
      },
      Math.max(1, Math.min(300000, deadline - this.#ctx.now())),
    );
    this.#expiry.unref();
  }

  #retain(view: ActiveView) {
    if (view.lease?.released) return;
    if (view.draining) this.#freeze(view);
    this.#views.delete(view.run.runId);
    const now = this.#ctx.now();
    const retained = [...this.#views.values()];
    const expiredViews = retained.filter((item) => expired(item, now));
    if (!expiredViews.length && this.#views.size >= 64) {
      const first = retained.find((item) => item.draining) ?? retained[0];
      if (first) expiredViews.push(first);
    }
    this.#expire(expiredViews);
    this.#views.set(view.run.runId, view);
    this.#scheduleExpiry(view.expires);
  }

  #start(
    actor: PluginActor,
    pkg: PluginPackage,
    actionId: string,
    input: unknown,
    mode: PluginRun["mode"],
    preview: boolean,
  ): ActiveView {
    const { workspaceId, installationId, generation } = pkg.installation;
    const run: PluginRun = {
      workspaceId,
      installationId,
      generation,
      actionId,
      status: "queued",
      mode,
      runId: newId("prun"),
    };
    return {
      owner: actor.id,
      session: actor.session,
      pkg,
      files: [],
      input,
      flags: {},
      prefs: pkg.builtin ? (input as ActiveView["prefs"]) : {},
      preview,
      issuedAt: this.#ctx.now(),
      expires: this.#ctx.now() + 5 * 60_000,
      run,
    };
  }

  #stateOperation<T>(view: ActiveView, capability: "state.read" | "state.write", operation: () => T) {
    if (view.preview || view.run.mode !== "read") return operation();
    const intent = {
      capability,
      purpose: view.run.actionId,
      resource: view.run.installationId,
      version: view.pkg.installation.digest,
      payloadDigest: digestOf(pluginCanonicalJson([view.input, view.writes ?? null])),
      dataClass: "restricted" as const,
    };
    const { handle } = this.#broker.issue(this.#access(view), intent);
    return this.#broker.consume(handle, () => this.#access(view), intent, operation);
  }

  #commitState(view: ActiveView) {
    const { state, writes, pkg, run, owner } = view;
    if (!writes) return;
    if (!state) reject("permission_denied");
    const action = pluginAction(pkg, run.actionId);
    const store = !view.preview && run.mode === "read" ? this.#ctx.repo.plugins : undefined;
    view.state = this.#stateOperation(view, "state.write", () =>
      commitPrivateState(pkg, owner, action, state, writes, store),
    );
    delete view.writes;
  }

  #progress(view: ActiveView, signal: AbortSignal, value: Pick<PluginProgress, "phase" | "completed" | "total">) {
    const { run } = view;
    const job = this.#jobs.get(run.runId);
    if (!job || job.view !== view || signal.aborted) return;
    const now = performance.now();
    if (job.lastUpdate !== undefined && now - job.lastUpdate < 100) return;
    try {
      this.#valid(view);
      job.progress = {
        ...value,
        type: "plugin.progress",
        runId: run.runId,
        ordinal: (job.progress?.ordinal ?? 0) + 1,
      };
      job.lastUpdate = now;
      this.#ctx.repo.write(() =>
        this.#ctx.notify(view.owner, {
          workspaceId: run.workspaceId,
          resourceId: run.runId,
          type: "plugin.run.changed",
          revision: run.frame?.revision ?? 0,
          status: "running",
        }),
      );
    } catch {
      job.controller.abort();
    }
  }

  async #script(view: ActiveView, program: string, signal: AbortSignal, event?: ScriptEvent) {
    const { pkg, run } = view;
    const executor = this.#ctx.options.scripts;
    if (!executor || !pkg.script || pkg.script.runtime !== executor.runtime) reject("isolation_unavailable");
    const progress = (value: PluginRunProgress) => this.#progress(view, signal, value);
    const action = pluginAction(pkg, run.actionId);
    if (action.entries[0]?.kind === "host" || action.entries[0]?.kind === "toolRef") {
      const sample = action.examples[0];
      if (!sample || event) reject("incompatible_contract");
      if (view.preview) {
        if (run.mode !== "sample" || !acceptsPluginValue(action.output, sample.output)) reject("permission_denied");
        return { ...run, status: "succeeded" as const, result: sample.output, sampleInput: sample.input };
      }
      const dispatch = (systemCall: "loading" | "invoking") => {
        signal.throwIfAborted();
        const next = { ...run, status: "running" as const, systemCall };
        this.#ctx.repo.write(() => this.#save(view.owner, next));
        view.run = next;
      };
      if (action.entries[0].kind === "toolRef") {
        if (!view.operation || view.automation || view.draining) reject("permission_denied");
        const result = await this.operations.run(
          () => this.#valid(view),
          pkg,
          action,
          view.operation,
          signal,
          () => dispatch("invoking"),
        );
        this.#valid(view);
        return { ...run, status: "succeeded" as const, result };
      }
      const check = () => {
        const caller = this.#valid(view);
        if (view.draining || view.automation || this.#closed) reject("scope_changed");
        return checkSystemTrust(this.#ctx, caller, pkg);
      };
      const { runtime, operator } = check();
      const value = await runtime.execute({
        hostId: this.#ctx.options.hostId,
        dataEpoch: this.#ctx.options.dataEpoch,
        operator,
        workspace: run.workspaceId,
        installation: run.installationId,
        generation: run.generation,
        digest: pkg.installation.digest,
        action,
        input: view.input,
        ...(run.serviceExpiresAt ? { serviceExpiresAt: run.serviceExpiresAt } : {}),
        program,
        signal,
        progress,
        check,
        dispatch: (systemCall) => {
          check();
          dispatch(systemCall);
        },
      });
      check();
      if (!acceptsPluginValue(action.output, value)) reject("incompatible_contract");
      return { ...run, status: "succeeded" as const, result: value };
    }
    const selected = selectsFile(action.uses)
      ? run.mode === "sample"
        ? syntheticFile(action.uses)
        : view.selected
      : undefined;
    const selectedFiles = selectsFile(action.uses)
      ? run.mode === "sample"
        ? [syntheticFile(action.uses)]
        : (view.selectedFiles ?? (view.selected ? [view.selected] : undefined))
      : undefined;
    if (selectsFile(action.uses) && !selected) reject("permission_denied");
    if (action.uses.includes("state.read") && !view.state) {
      const store = !view.preview && run.mode === "read" ? this.#ctx.repo.plugins : undefined;
      view.state = this.#stateOperation(view, "state.read", () => loadPrivateState(pkg, view.owner, store));
    }
    const output = await executor.execute({
      ...(view.state ? { state: { ...view.state.values } } : {}),
      ...(selected ? { selection: selected } : {}),
      ...(selectedFiles ? { selectedFiles } : {}),
      ...(view.tree ? { tree: view.tree } : {}),
      program,
      action,
      input: view.input,
      signal,
      flags: view.flags,
      progress,
      files: action.uses.includes("workspace.changes.read") ? view.files : [],
      ...(event ? { event } : {}),
    });
    signal.throwIfAborted();
    if (output.writes) {
      if (!view.state || !action.uses.includes("state.write") || (pkg.script.view && run.actionId === "open" && !event))
        reject("permission_denied");
      view.writes = output.writes;
      if (view.preview || run.mode === "sample") this.#commitState(view);
    }
    if (output.workspacePlan !== undefined) {
      if (!action.uses.includes("workspace.files.write")) reject("permission_denied");
      view.workspacePlan = [...output.workspacePlan];
    } else delete view.workspacePlan;
    const { suggestion: _old, patchStatus: _prior, ...metadata } = run;
    let suggestion: PluginPatch | undefined;
    if (output.replacement !== undefined) {
      if (
        !selected ||
        selected.text === undefined ||
        !action.uses.includes("workspace.patch.propose") ||
        Buffer.byteLength(output.replacement) > 65536
      )
        reject("permission_denied");
      if (run.mode === "read") {
        const intent = {
          capability: "workspace.patch.propose" as const,
          purpose: run.actionId,
          resource: selected.path,
          version: selected.version,
          payloadDigest: digestOf(output.replacement),
          dataClass: "workspace" as const,
        };
        const { handle } = this.#broker.issue(this.#access(view), intent);
        this.#broker.consume(
          handle,
          () => this.#access(view),
          intent,
          () => {},
        );
      }
      if (output.replacement !== selected.text)
        suggestion = {
          path: selected.path,
          version: selected.version,
          before: selected.text,
          after: output.replacement,
        };
    }
    if (
      suggestion &&
      run.mode === "read" &&
      !view.preview &&
      action.uses.includes("workspace.patch.apply") &&
      this.#ctx.options.applySelectedEdit &&
      suggestion.after.trim() &&
      suggestion.before.split("\n").length + suggestion.after.split("\n").length <= 200
    ) {
      const issued = this.#broker.issue(this.#access(view), this.#editIntent(view, suggestion), 300000);
      if (!issued.requestDigest) reject("permission_denied");
      suggestion.approval = { handle: issued.handle, requestDigest: issued.requestDigest, expiresAt: issued.expires };
    }
    const updated = {
      ...metadata,
      ...(view.workspacePlan ? { workspacePlan: view.workspacePlan } : {}),
      ...(suggestion ? { suggestion } : {}),
    };
    const isView = pkg.script.view && action.id === "open";
    if (output.kind === "result") {
      if (isView || !acceptsPluginValue(action.output, output.value)) reject("incompatible_contract");
      const steps =
        action.optionalUses.length && run.mode === "read" && !view.preview
          ? [...action.uses, ...this.#catalog.availableOptional(this.#valid(view), action)]
          : action.uses;
      return {
        ...updated,
        status: "succeeded" as const,
        result: output.value,
        ...(run.mode === "read" &&
        !view.preview &&
        selected?.diff &&
        (steps.includes("model.request") || (steps.includes("agent.delegate") && this.#ctx.options.models?.delegate)) &&
        this.#ctx.options.models
          ? { model: { status: "available" as const } }
          : {}),
        ...(run.mode === "read" && !view.preview && steps.includes("git.pr.draft") && this.#ctx.options.pulls
          ? { pull: { status: "available" as const } }
          : {}),
        ...(run.mode === "read" &&
        !view.preview &&
        selected &&
        (view.reviewed?.testTarget || (action.uses.includes("task.run") && siblingTest(selected.path))) &&
        steps.includes("task.run") &&
        executor.runTest
          ? { task: { status: "available" as const } }
          : {}),
        ...(run.mode === "sample" ? { sampleInput: view.input } : {}),
      };
    }
    if (!isView) reject("incompatible_contract");
    const { frame, slots } = bindScriptFrame(output.root, run.runId, run.generation, (run.frame?.revision ?? 0) + 1);
    view.bindings = { slots, expected: output.expected };
    view.flags = output.flags;
    return { ...updated, status: "succeeded" as const, frame };
  }

  #ownSample(previous: ActiveView | null | undefined, actor: PluginActor, pkg: PluginPackage) {
    const now = this.#ctx.now();
    return previous?.preview &&
      previous.run.mode === "sample" &&
      previous.owner === actor.id &&
      previous.session === actor.session &&
      previous.issuedAt <= now &&
      previous.expires > now &&
      !previous.lease?.released &&
      previous.run.installationId === pkg.installation.installationId &&
      previous.run.workspaceId === pkg.installation.workspaceId
      ? previous
      : null;
  }

  readonly #trialLifetime = new AbortController();
  /** Execute only a pure action in a fresh isolated context. Never attach the
   * operator's input to an Agent-owned sample or a durable command. */
  async textTrial(
    actor: PluginActor,
    workspace: string,
    request: PluginTextTrial,
    cancel: AbortSignal,
    checked: () => PluginPackage,
    requestHook = false,
  ) {
    const { draftId, revision, digest, actionId, input } = request;
    const runner = this.#ctx.options.scripts;
    if (!runner || this.#closed) reject("isolation_unavailable");
    const revoked = new AbortController();
    const watch = this.#ctx.watchSource(actor, workspace, () => revoked.abort());
    const signal = AbortSignal.any([revoked.signal, cancel, this.#trialLifetime.signal, AbortSignal.timeout(10000)]);
    try {
      const run = { workspaceId: workspace, installationId: draftId, generation: revision, mode: "sample" as const };
      return await this.#scripts.run({ owner: actor.id, preview: true, run }, signal, async () => {
        const pkg = checked();
        const action = pluginAction(pkg, actionId);
        if (!watch.active() || !pkg.script || pkg.script.runtime !== runner.runtime || !isPluginTextAction(action))
          reject("permission_denied");
        if (!acceptsPluginValue(action.input, input)) reject("quota_exceeded");
        const program = loadProgram(this.#ctx.repo.plugins, workspace, draftId, pkg.script);
        const output = await runner
          .execute({ program, action, input, flags: {}, files: [], signal, requestHook })
          .catch(() => reject("interrupted"));
        signal.throwIfAborted();
        checked();
        if (!watch.active()) reject("scope_changed");
        if (
          output.kind !== "result" ||
          output.writes !== undefined ||
          output.replacement !== undefined ||
          !acceptsPluginValue(action.output, output.value)
        )
          reject("incompatible_contract");
        return PluginTextResult.parse({ revision, digest, actionId, result: output.value });
      });
    } finally {
      watch.close();
    }
  }

  async prepareScript(
    actor: PluginActor,
    pkg: PluginPackage,
    program: string,
    signal: AbortSignal,
    previousId?: string,
  ) {
    this.#catalog.guard(actor, pkg);
    const action = pluginAction(pkg, primaryAction(pkg));
    const view = this.#start(actor, pkg, action.id, sampleInput(action), "sample", true);
    view.files = pluginSampleChanges;
    if (action.uses.includes("workspace.directory.read")) view.tree = syntheticTree();
    const previous = this.#ownSample(previousId ? this.#views.get(previousId) : null, actor, pkg);
    if (previous?.pkg.script) view.flags = previous.flags;
    const checks = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    return this.#scripts.run(view, checks, async () => {
      this.#valid(view);
      view.run = await this.#script(view, program, checks);
      this.#valid(view);
      for (const id of pkg.installation.actions) {
        if (id === action.id) continue;
        checks.throwIfAborted();
        const trial = this.#start(actor, pkg, id, sampleInput(pluginAction(pkg, id)), "sample", true);
        trial.files = pluginSampleChanges;
        if (pluginAction(pkg, id).uses.includes("workspace.directory.read")) trial.tree = syntheticTree();
        await this.#script(trial, program, checks);
        this.#valid(trial);
      }
      return view;
    });
  }

  sample(actor: PluginActor, pkg: PluginPackage, previousId: string | undefined, view: ActiveView) {
    this.#catalog.guard(actor, pkg);
    const previous = previousId ? this.#views.get(previousId) : null;
    // This ID is the previous checkpoint from the same draft. Completing a
    // replacement retires it even when a different session built this sample.
    const replaced =
      previous?.preview &&
      previous.run.mode === "sample" &&
      previous.run.installationId === pkg.installation.installationId &&
      previous.run.workspaceId === pkg.installation.workspaceId
        ? previous
        : null;
    if (!pkg.script || view.pkg !== pkg || view.owner !== actor.id || !view.preview || view.run.mode !== "sample")
      reject("incompatible_contract");
    const viewLease = newId("pview");
    view.lease = { id: viewLease, released: false };
    this.#save(actor.id, view.run, undefined, { view, actor });
    if (replaced && this.#jobs.has(replaced.run.runId))
      this.#save(replaced.owner, { ...replaced.run, status: "cancelled" });
    this.#ctx.repo.afterCommit(() => {
      if (replaced) this.#stop(replaced.run.runId);
      this.#retain(view);
      // A completed synthetic frame can still be inspected by a human after
      // its author finishes. It remains bound to the initiating browser.
      if (actor.browserSession) this.#watchSource(actor, view.run.workspaceId, view.run.runId, "draft-sample");
    });
    return { runId: view.run.runId, viewLease };
  }

  #watchSource(actor: PluginActor, workspace: string, id: string, kind: "live" | "draft-sample" = "live") {
    const grant = pluginDevice(actor);
    if (!grant && !actor.browserSession && actor.kind !== "agent") return;
    const stop = () => {
      if (this.#closed) return;
      if (this.#selections.has(id)) this.#dropSelection(id);
      const view = this.#jobs.get(id)?.view ?? this.#views.get(id);
      if (view) this.#expire([view]);
    };
    const close =
      kind === "draft-sample" && actor.browserSession
        ? this.#ctx.watchBrowser(actor.browserSession, stop)
        : this.#ctx.watchSource(actor, workspace, stop).close;
    // Expiry can race registration and synchronously invoke the callback.
    if (this.#selections.has(id) || this.#jobs.has(id) || this.#views.has(id))
      this.#sourceWatches.set(id, { device: !!grant, close });
    else close();
  }

  #unwatch(id: string) {
    this.#sourceWatches.get(id)?.close();
    this.#sourceWatches.delete(id);
    if (!this.#selections.size && this.#expiringViews().next().done) {
      clearTimeout(this.#expiry);
      this.#deadline = Number.POSITIVE_INFINITY;
    }
  }

  #dropSelection(id: string) {
    this.#selections.delete(id);
    this.#unwatch(id);
  }

  #scope(actor: PluginActor, pkg: PluginPackage, action: string) {
    const { workspaceId, installationId, generation, digest } = pkg.installation;
    return JSON.stringify([actor.id, actor.session, workspaceId, installationId, generation, digest, action]);
  }

  async #readSelectedFiles(
    view: ActiveView,
    paths: readonly string[],
    versions: ReadonlyMap<string, string> | undefined,
    signal: AbortSignal,
  ) {
    const read = this.#ctx.options.readSelectedFile;
    const action = pluginAction(view.pkg, view.run.actionId);
    const text = action.uses.includes("workspace.files.read");
    const diff = action.uses.includes("workspace.diff.read");
    if (!read || (!text && !diff) || !view.pkg.script || view.preview) reject("permission_denied");
    const unique = [...new Set(paths)];
    if (!unique.length || unique.length > 32) reject("quota_exceeded");
    const files: SelectedFile[] = [];
    let bytes = 0;
    for (const path of unique) {
      for (const capability of ["workspace.files.read", "workspace.diff.read"] as const) {
        if (!action.uses.includes(capability)) continue;
        const intent = {
          capability,
          purpose: action.id,
          resource: path,
          version: versions?.get(path) ?? "review",
          payloadDigest: digestOf(pluginCanonicalJson(view.input)),
          dataClass: "workspace" as const,
        };
        const { handle } = this.#broker.issue(this.#access(view), intent);
        this.#broker.consume(
          handle,
          () => this.#access(view),
          intent,
          () => {},
        );
      }
      const file = await read(
        view.run.workspaceId,
        path,
        { text, diff, write: action.uses.includes("workspace.patch.apply") },
        signal,
      );
      signal.throwIfAborted();
      this.#valid(view);
      if (
        file.path !== path ||
        (versions?.get(path) !== undefined && file.version !== versions.get(path)) ||
        (file.text !== undefined) !== text ||
        (file.diff !== undefined) !== diff
      )
        reject("scope_changed");
      bytes += Buffer.byteLength(file.text ?? "") + Buffer.byteLength(file.diff ?? "");
      if (bytes > 512 * 1024) reject("quota_exceeded");
      files.push(file);
    }
    return files;
  }

  async #readSelected(view: ActiveView, path: string, version: string | undefined, signal: AbortSignal) {
    const files = await this.#readSelectedFiles(
      view,
      [path],
      version === undefined ? undefined : new Map([[path, version]]),
      signal,
    );
    const file = files[0];
    if (!file) reject("scope_changed");
    return file;
  }

  async reviewSelection(actor: PluginActor, pkg: PluginPackage, cmd: PluginSelectionRequest, signal: AbortSignal) {
    const installation = pkg.installation;
    if (
      this.#closed ||
      actor.kind !== "operator" ||
      actor.readOnly ||
      installation.status !== "active" ||
      installation.generation !== cmd.generation ||
      !installation.selectionActions?.includes(cmd.actionId) ||
      !acceptsPluginValue(pluginAction(pkg, cmd.actionId).input, cmd.input)
    )
      reject("permission_denied");
    if (this.#catalog.unavailableActions(pkg).includes(cmd.actionId)) reject("isolation_unavailable");
    const testTarget = cmd.testTarget;
    const requested = pluginAction(pkg, cmd.actionId);
    if (
      testTarget &&
      (!this.#ctx.options.scripts?.stagedModules ||
        (!requested.uses.includes("task.run") &&
          !this.#catalog.availableOptional(actor, requested).includes("task.run")) ||
        !validTestTarget(cmd.path, testTarget))
    )
      reject("permission_denied");
    const view = this.#start(actor, pkg, cmd.actionId, cmd.input, "read", false);
    const scope = this.#scope(actor, pkg, cmd.actionId);
    const revision = this.#ctx.safety(installation.workspaceId).revision;
    const paths = [cmd.path, ...(cmd.paths ?? [])].filter((path, index, all) => all.indexOf(path) === index);
    const files = await this.#readSelectedFiles(
      view,
      paths,
      undefined,
      AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    );
    const file = files[0];
    if (!file) reject("scope_changed");
    if (this.#closed || revision !== this.#ctx.safety(installation.workspaceId).revision) reject("scope_changed");
    const now = this.#ctx.now();
    for (const [id, selection] of this.#selections)
      if (selection.expires <= now || selection.issuedAt > now) this.#dropSelection(id);
    if (this.#selections.size >= 64) reject("quota_exceeded");
    const handle = newId("psel");
    const expiresAt = now + 60000;
    this.#selections.set(handle, {
      scope,
      issuedAt: now,
      expires: expiresAt,
      paths: new Set(paths),
      reviewed: {
        path: cmd.path,
        version: file.version,
        input: digestOf(pluginCanonicalJson(cmd.input)),
        ...(testTarget ? { testTarget } : {}),
        files,
      },
      files,
    });
    this.#scheduleExpiry(expiresAt);
    this.#watchSource(actor, view.run.workspaceId, handle);
    if (!this.#selections.has(handle)) reject("scope_changed");
    return { ...file, files, handle, expiresAt };
  }

  selection(actor: PluginActor, pkg: PluginPackage, cmd: Extract<PluginCommand, { type: "plugin.selection" }>) {
    this.#catalog.guard(actor, pkg);
    if (pkg.installation.status !== "active" || cmd.generation !== pkg.installation.generation)
      reject("generation_conflict");
    if (
      programSource(pkg, [cmd.actionId]) !== "workspace.changes.read" ||
      !pluginAction(pkg, cmd.actionId).slots.includes("selection")
    )
      reject("permission_denied");
    const now = this.#ctx.now();
    for (const [id, selection] of this.#selections)
      if (selection.issuedAt > now || selection.expires <= now) this.#dropSelection(id);
    if (this.#selections.size >= 64) reject("quota_exceeded");
    const handle = newId("psel");
    const selection = {
      issuedAt: now,
      scope: this.#scope(actor, pkg, cmd.actionId),
      expires: now + 60000,
      paths: new Set(cmd.paths),
    };
    this.#ctx.repo.afterCommit(() => {
      this.#selections.set(handle, selection);
      this.#scheduleExpiry(selection.expires);
      this.#watchSource(actor, cmd.workspaceId, handle);
    });
    return { handle };
  }

  serviceLeases(workspace: string): ServiceLease[] {
    const leases: ServiceLease[] = [];
    for (const [runId, { view }] of this.#jobs) {
      const { installationId, actionId, generation, serviceExpiresAt } = view.run;
      if (view.run.workspaceId === workspace && serviceExpiresAt)
        leases.push({
          runId,
          installationId,
          generation,
          actionId,
          expiresAt: serviceExpiresAt,
          title: view.pkg.installation.title,
        });
    }
    return leases;
  }

  async releaseServices(actor: PluginActor, workspace: string, leases: ServiceLease[]) {
    if (JSON.stringify(this.serviceLeases(workspace)) !== JSON.stringify(leases)) reject("consent_expired");
    const jobs = leases.map(({ runId }) => {
      const job = this.#jobs.get(runId);
      if (
        !job?.completion ||
        job.view.owner !== actor.id ||
        job.view.session !== actor.session ||
        job.view.run.systemCall !== "invoking" ||
        job.controller.signal.aborted
      )
        reject("generation_conflict");
      checkSystemTrust(this.#ctx, this.#valid(job.view), job.view.pkg);
      return job;
    });
    for (const job of jobs) job.controller.abort();
    await Promise.all(jobs.map((job) => job.completion));
    this.checkReleasedServices(actor, workspace, leases);
    // A manual stop committed during cleanup cancels just that resumption.
    // Keep the reviewed snapshot intact for the activation transaction.
    return { snapshot: leases, resume: leases.filter((_, i) => !jobs[i]?.userStopped) };
  }

  checkReleasedServices(actor: PluginActor, workspace: string, leases: ServiceLease[]) {
    if (this.serviceLeases(workspace).length) reject("generation_conflict");
    for (const lease of leases) {
      const row = this.#ctx.repo.plugins.record(workspace, "run", lease.runId);
      const run = row?.data as PluginRun | undefined;
      if (
        row?.owner !== actor.id ||
        run?.systemCall !== "stopped" ||
        run.status !== "cancelled" ||
        run.generation !== lease.generation ||
        run.installationId !== lease.installationId ||
        run.actionId !== lease.actionId ||
        run.serviceExpiresAt !== lease.expiresAt
      )
        reject("outcome_unknown");
    }
  }

  /** Called inside the activation transaction. The next service can only
   * start after the new installation, route and run intent have committed. */
  resumeServices(actor: PluginActor, workspace: string, updated: string, commandId: string, leases: ServiceLease[]) {
    for (const lease of leases) {
      if (lease.expiresAt <= this.#ctx.now()) continue;
      const pkg = this.#catalog.lookup(actor, workspace, lease.installationId);
      const { generation, installationId, actions } = pkg.installation;
      if (generation !== lease.generation + Number(installationId === updated)) reject("generation_conflict");
      if (!actions.includes(lease.actionId)) continue;
      const entry = pluginAction(pkg, lease.actionId).entries[0];
      if (entry?.kind !== "host" || !entry.service) continue;
      this.invoke(
        actor,
        pkg,
        {
          type: "plugin.invoke",
          workspaceId: workspace,
          installationId,
          actionId: lease.actionId,
          generation,
          commandId,
          input: {},
          resourceRefs: [],
        },
        { serviceUntil: lease.expiresAt },
      );
    }
  }

  serviceInfo(
    actor: PluginActor,
    pkg: PluginPackage,
    id: string,
  ): Pick<PluginSystemAccess, "service" | "serviceIssue" | "serviceIssueRunId"> {
    const service = this.serviceStatus(pkg, id);
    if (service) return { service };
    const { workspaceId, installationId, generation } = pkg.installation;
    const last = recentRuns(this.#ctx.repo.plugins, workspaceId, actor.id, installationId).find(
      (row) => row.generation === generation && row.actionId === id && row.mode === "read",
    );
    const raw = last
      ? (this.#ctx.repo.plugins.record(workspaceId, "run", last.runId)?.data as PluginRun | undefined)
      : undefined;
    if (last?.status === "outcome_unknown" && !raw?.serviceRecovery)
      return { serviceIssue: "outcome_unknown", serviceIssueRunId: last.runId };
    if (last?.status === "failed") return { serviceIssue: "interrupted", serviceIssueRunId: last.runId };
    return {};
  }

  serviceStatus(pkg: PluginPackage, id: string): PluginSystemAccess["service"] {
    for (const [runId, { view, controller }] of this.#jobs) {
      const { run } = view;
      if (
        run.serviceExpiresAt &&
        run.workspaceId === pkg.installation.workspaceId &&
        run.installationId === pkg.installation.installationId &&
        run.actionId === id &&
        run.generation === pkg.installation.generation
      ) {
        return {
          runId,
          expiresAt: run.serviceExpiresAt,
          state: controller.signal.aborted ? "stopping" : run.systemCall === "invoking" ? "running" : "starting",
        };
      }
    }
    return undefined;
  }

  stopService(pkg: PluginPackage, id: string, runId: string) {
    const status = this.serviceStatus(pkg, id);
    if (!status || status.runId !== runId) reject("generation_conflict");
    this.#ctx.repo.afterCommit(() => {
      const job = this.#jobs.get(runId);
      if (!job) return;
      job.userStopped = true;
      job.controller.abort();
    });
    return { runId };
  }

  /** A Host restart cannot prove whether a trusted service performed an
   * external effect before its process disappeared. The operator can
   * acknowledge that uncertainty after checking the old process and
   * resources. We keep the run outcome_unknown and only retire the restart
   * guard so the next service start is an explicit, fresh operation. */
  reconcileService(
    actor: PluginActor,
    pkg: PluginPackage,
    id: string,
    runId: string,
    expectedGeneration: number,
    digest: string,
    binding: string,
    commandId: string,
  ) {
    const record = this.#ctx.repo.plugins.record(pkg.installation.workspaceId, "run", runId);
    const run = record?.data as PluginRun | undefined;
    if (
      !record ||
      record.owner !== actor.id ||
      run?.workspaceId !== pkg.installation.workspaceId ||
      run.installationId !== pkg.installation.installationId ||
      run.actionId !== id ||
      run.mode !== "read" ||
      run.status !== "outcome_unknown" ||
      !run.serviceExpiresAt ||
      run.serviceRecovery ||
      run.diagnostic?.code !== "outcome_unknown" ||
      run.generation !== expectedGeneration ||
      expectedGeneration !== pkg.installation.generation ||
      digest !== pkg.installation.digest ||
      this.serviceStatus(pkg, id)
    )
      reject("generation_conflict");
    // The binding is checked by PluginService against the current system
    // access projection. Keep this parameter in the method signature so the
    // durable operation remains visibly tied to that reviewed scope.
    if (!binding) reject("consent_expired");
    const recovered: PluginRun = {
      ...run,
      serviceRecovery: { at: this.#ctx.now(), commandId },
    };
    this.#save(record.owner, recovered, commandId);
    return { runId };
  }
  invoke(
    actor: PluginActor,
    pkg: PluginPackage,
    cmd: Extract<PluginCommand, { type: "plugin.invoke" }>,
    modeOverride?:
      | { preview: "read" | "sample" }
      | { automation: NonNullable<ActiveView["automation"]> }
      | { serviceSeconds: number }
      | { serviceUntil: number }
      | { operation: OperationApproval },
  ) {
    const preview = !!modeOverride && "preview" in modeOverride;
    const synthetic = preview && modeOverride.preview === "sample";
    const automation = modeOverride && "automation" in modeOverride ? modeOverride.automation : undefined;
    this.#catalog.guard(actor, pkg);
    const { generation, status } = pkg.installation;
    if (cmd.generation !== generation || status !== "active") reject("generation_conflict");
    const action = pluginAction(pkg, cmd.actionId);
    if (!synthetic && this.#catalog.unavailableActions(pkg).includes(cmd.actionId)) reject("isolation_unavailable");
    if (cmd.resourceRefs.length > 1 || !acceptsPluginValue(action.input, cmd.input)) reject("scope_changed");
    const entry = action.entries[0];
    const hostAction = entry?.kind === "host";
    const operation = modeOverride && "operation" in modeOverride ? modeOverride.operation : undefined;
    if (!synthetic && (entry?.kind === "toolRef") !== !!operation) reject("permission_denied");
    const seconds = modeOverride && "serviceSeconds" in modeOverride ? modeOverride.serviceSeconds : undefined;
    const until = modeOverride && "serviceUntil" in modeOverride ? modeOverride.serviceUntil : undefined;
    const duration = seconds === undefined ? undefined : seconds * 1000;
    const service = duration !== undefined || until !== undefined;
    if (!synthetic && !!(hostAction && entry.service) !== service) reject("permission_denied");
    if (service) {
      if (
        actor.kind !== "operator" ||
        actor.id !== "local-operator" ||
        (seconds !== undefined && (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > 3600)) ||
        (until !== undefined &&
          (!Number.isSafeInteger(until) || until <= this.#ctx.now() || until > this.#ctx.now() + 3600000))
      )
        reject("permission_denied");
      if (this.serviceStatus(pkg, cmd.actionId)) reject("generation_conflict");
      if (
        [...this.#jobs.values()].filter(
          (job) => job.view.run.serviceExpiresAt && job.view.run.workspaceId === cmd.workspaceId,
        ).length >= 2
      )
        reject("quota_exceeded");
    }
    if (hostAction && !synthetic) {
      if (preview || automation || cmd.resourceRefs.length) reject("permission_denied");
      checkSystemTrust(this.#ctx, actor, pkg);
    }
    const mode =
      synthetic || (!hostAction && !operation && programSource(pkg, [cmd.actionId]) === "sample") ? "sample" : "read";
    if (mode === "read" && action.uses.includes("state.read") && (actor.kind !== "operator" || actor.readOnly))
      reject("permission_denied");
    if (
      action.uses.includes("git.pr.draft") &&
      !synthetic &&
      (actor.kind !== "operator" || actor.readOnly || cmd.resourceRefs.length)
    )
      reject("permission_denied");
    const view = this.#start(actor, pkg, cmd.actionId, cmd.input, mode, preview);
    if (operation) view.operation = operation;
    if (service) {
      view.expires = until ?? view.issuedAt + (duration ?? 0);
      view.run.serviceExpiresAt = view.expires;
    }
    if (automation) {
      if (
        cmd.resourceRefs.length ||
        mode !== "read" ||
        actor.kind !== "operator" ||
        (pkg.script?.view && cmd.actionId === "open") ||
        action.uses.length !== 1 ||
        action.uses[0] !== "workspace.changes.read" ||
        action.optionalUses.length
      )
        reject("permission_denied");
      view.automation = automation;
      view.expires = Math.min(view.expires, automation.expiresAt);
    }
    if (
      !automation &&
      !preview &&
      !selectsFile(action.uses) &&
      pkg.installation.origin !== "builtin" &&
      actor.kind === "operator" &&
      !actor.readOnly &&
      pkg.script?.view &&
      cmd.actionId === "open"
    ) {
      const persisted = readPreferences(this.#ctx.repo.plugins, pkg, actor.id);
      Object.assign(view.flags, persisted.values);
      view.preferenceRevisions = persisted.revisions;
    }
    const handle = cmd.resourceRefs[0];
    const requires = selectsFile(action.uses) && !synthetic;
    if (requires && (!handle || actor.kind !== "operator" || actor.readOnly || preview)) reject("permission_denied");
    if (handle) {
      const selection = this.#selections.get(handle);
      if (selection && (selection.issuedAt > this.#ctx.now() || selection.expires <= this.#ctx.now())) {
        this.#dropSelection(handle);
        reject("scope_changed");
      }
      if (
        !selection ||
        selection.scope !== this.#scope(actor, pkg, cmd.actionId) ||
        !!selection.reviewed !== requires ||
        (selection.reviewed && selection.reviewed.input !== digestOf(pluginCanonicalJson(cmd.input)))
      )
        reject("scope_changed");
      if (selection.reviewed) view.reviewed = selection.reviewed;
      if (selection.files) {
        view.selectedFiles = selection.files;
        const file = selection.files[0];
        if (!file) reject("scope_changed");
        view.selected = file;
      }
      view.paths = selection.paths;
      this.#ctx.repo.afterCommit(() => this.#dropSelection(handle));
    }
    if (this.#jobs.size >= 16) reject("quota_exceeded");
    this.#save(actor.id, view.run, cmd.commandId, { view, actor });
    view.lease = { id: newId("pview"), released: false };
    if (!preview && actor.kind === "operator")
      rememberRun(this.#ctx.repo.plugins, actor.id, view.run, pkg, view.issuedAt, cmd.commandId);
    this.#ctx.repo.afterCommit(() => {
      const completion = this.#execute(view);
      const job = this.#jobs.get(view.run.runId);
      if (job && service) job.completion = completion;
      this.#watchSource(actor, cmd.workspaceId, view.run.runId);
    });
    return { runId: view.run.runId, viewLease: view.lease.id };
  }

  #access(view: ActiveView): PluginAccess {
    if (view.draining) reject("generation_conflict");
    const actor = this.#valid(view);
    const { runId, workspaceId, actionId, installationId, generation } = view.run;
    const action = pluginAction(view.pkg, actionId);
    const entry = action.entries[0];
    if (!entry) reject("incompatible_contract");
    const capabilities = this.#catalog.support().capabilities;
    const installed = view.pkg.installation;
    const permitted =
      installed.origin === "builtin" ||
      (view.preview
        ? actor.kind === "operator"
        : view.pkg.subjects.includes(actor.id) || sharedTools(this.#ctx, actor, view.pkg).includes(actionId));
    const channel =
      this.#catalog.acceptsEntry(actor, view.pkg) && entry.kind === (view.pkg.script ? "script" : "builtin");
    const available =
      entry.kind === "script" && actor.kind === "operator" && !actor.readOnly
        ? capabilities
        : ["workspace.changes.read" as const];
    const granted =
      permitted && installed.actions.includes(action.id)
        ? [...action.uses, ...this.#catalog.availableOptional(actor, action)]
        : [];
    return {
      scope: {
        host: this.#ctx.options.hostId,
        dataEpoch: this.#ctx.options.dataEpoch,
        workspace: workspaceId,
        principal: actor.id,
        session: actor.session,
        installation: installationId,
        generation,
        digest: view.pkg.installation.digest,
        policyEpoch: this.#ctx.safety(workspaceId).revision,
        action: actionId,
        run: runId,
      },
      enabled: view.pkg.installation.status === "active",
      readOnly: actor.readOnly,
      action,
      entry,
      channel: new Set(channel ? available.filter((cap) => pluginChannelSupports(actor, cap)) : []),
      host: new Set(capabilities),
      principal: new Set(available.filter((cap) => hasPluginCapability(actor, cap))),
      delegated: new Set(available.filter((cap) => hasPluginCapability(actor, cap))),
      granted: new Set(granted),
    };
  }

  #pullScope(actor: PluginActor, workspace: string, id: string) {
    const view = this.#views.get(id);
    const stored = this.#ctx.repo.plugins.record(workspace, "run", id);
    const saved = stored?.data as PluginRun | undefined;
    if (
      !view ||
      view.lease?.released ||
      this.#closed ||
      view.preview ||
      !view.pkg.script ||
      view.run.mode !== "read" ||
      !view.run.pull ||
      view.run.status !== "succeeded" ||
      view.run.workspaceId !== workspace ||
      view.owner !== actor.id ||
      actor.session !== view.session ||
      actor.readOnly ||
      actor.kind !== "operator" ||
      this.#jobs.has(id) ||
      saved?.status !== "succeeded" ||
      saved.diagnostic ||
      stored?.owner !== actor.id ||
      saved.generation !== view.run.generation ||
      !declaredCapabilities(pluginAction(view.pkg, view.run.actionId)).includes("git.pr.draft")
    )
      reject("permission_denied");
    const initial = this.#access(view).scope.policyEpoch;
    return {
      view,
      run: view.run,
      access: () => {
        if (this.#closed || this.#views.get(id) !== view) reject("scope_changed");
        const live = this.#access(view);
        if (live.scope.policyEpoch !== initial) reject("scope_changed");
        return live;
      },
    };
  }
  pullTarget(actor: PluginActor, workspace: string, id: string, signal: AbortSignal) {
    return this.#pulls.target(this.#pullScope(actor, workspace, id), signal);
  }
  /** Replace only this operation's pending choice. A late result from an
   * earlier selection must never replace the one the operator is viewing. */
  #beginReview(view: ActiveView, slot: ReviewSlot) {
    const prior = view[slot];
    if (prior) this.#broker.discard(prior.handle);
    delete view[slot];
    view.reviews ??= {};
    const reviews = view.reviews;
    const run = view.run;
    const attempt = Symbol();
    reviews[slot] = attempt;
    return (approval: { handle: string } | undefined, check: () => void) => {
      try {
        if (reviews[slot] !== attempt || view.run !== run || this.#views.get(run.runId) !== view)
          reject("scope_changed");
        check();
      } catch (error) {
        if (approval) this.#broker.discard(approval.handle);
        throw error;
      }
    };
  }

  reviewPull(actor: PluginActor, workspace: string, input: PluginPullRequest, signal: AbortSignal) {
    const scope = this.#pullScope(actor, workspace, input.runId);
    const verify = this.#beginReview(scope.view, "pullApproval");
    return this.#pulls.review(scope, input, signal, (approval) => {
      verify(approval, () => this.#pullScope(actor, workspace, input.runId));
      scope.view.pullApproval = approval;
    });
  }
  createPull(actor: PluginActor, cmd: Extract<PluginCommand, { type: "plugin.pull.create" }>) {
    const { workspaceId, runId, handle, requestDigest, commandId } = cmd;
    const scope = this.#pullScope(actor, workspaceId, runId),
      { view } = scope;
    const approval = view.pullApproval;
    if (
      !approval ||
      approval.handle !== handle ||
      approval.requestDigest !== requestDigest ||
      approval.expiresAt <= this.#ctx.now() ||
      (view.run.pull?.status !== "available" && view.run.pull?.status !== "declined")
    )
      reject("permission_denied");
    if (this.#jobs.size >= 16) reject("quota_exceeded");
    this.#pulls.reserve(scope, approval, commandId);
    const pending: PluginRun = { ...view.run, status: "running", pull: { status: "submitting" } };
    this.#save(view.owner, pending, commandId);
    this.#ctx.repo.afterCommit(() => {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      delete view.pullApproval;
      this.#jobs.set(runId, { controller, view });
      view.run = pending;
      void this.#pulls
        .submit(scope, approval, signal)
        .then((pull) => {
          if (this.#closed) return;
          this.#ctx.repo.write(() => {
            this.#pulls.finish(workspaceId, approval, pull);
            if (this.#jobs.get(runId)?.controller !== controller || this.#views.get(runId) !== view) return;
            const updated: PluginRun = { ...pending, status: "succeeded", pull };
            this.#save(view.owner, updated);
            this.#ctx.repo.afterCommit(() => {
              view.run = updated;
              this.#settled(runId);
            });
          });
        })
        .catch(() => this.#stop(runId))
        .finally(() => this.#broker.discard(handle));
    });
    return { runId, effectId: handle };
  }

  #selectedScope(
    actor: PluginActor,
    workspace: string,
    id: string,
    operation: "task.run" | "model.request" | "agent.delegate",
  ) {
    const view = this.#views.get(id);
    if (
      !view ||
      view.lease?.released ||
      !view.reviewed ||
      (operation === "task.run" ? !view.run.task : !view.run.model) ||
      this.#closed ||
      view.preview ||
      !view.pkg.script ||
      view.run.mode !== "read" ||
      view.run.workspaceId !== workspace ||
      view.owner !== actor.id ||
      view.session !== actor.session ||
      actor.kind !== "operator" ||
      actor.readOnly ||
      (operation === "task.run" ? !this.#ctx.options.scripts?.runTest : !this.#ctx.options.models) ||
      !declaredCapabilities(pluginAction(view.pkg, view.run.actionId)).includes(operation)
    )
      reject("permission_denied");
    const initial = this.#access(view).scope.policyEpoch;
    return {
      view,
      run: view.run,
      reviewed: view.reviewed,
      access: () => {
        if (this.#closed || this.#views.get(id) !== view) reject("scope_changed");
        const live = this.#access(view);
        if (live.scope.policyEpoch !== initial) reject("scope_changed");
        return live;
      },
    };
  }

  #selectedReady(
    actor: PluginActor,
    workspace: string,
    id: string,
    operation: "task.run" | "model.request" | "agent.delegate",
  ) {
    const scope = this.#selectedScope(actor, workspace, id, operation);
    const saved = this.#ctx.repo.plugins.record(workspace, "run", id);
    const last = saved?.data as PluginRun | undefined;
    if (
      (operation === "task.run" ? scope.run.task?.status : scope.run.model?.status) !== "available" ||
      scope.run.status !== "succeeded" ||
      saved?.owner !== actor.id ||
      last?.status !== "succeeded" ||
      last.generation !== scope.run.generation ||
      last.diagnostic ||
      this.#jobs.has(id)
    )
      reject("permission_denied");
    return scope;
  }

  #testReady(actor: PluginActor, workspace: string, id: string) {
    return this.#selectedReady(actor, workspace, id, "task.run");
  }

  #modelScope(actor: PluginActor, workspace: string, id: string, delegated: boolean) {
    const scope = this.#selectedReady(actor, workspace, id, delegated ? "agent.delegate" : "model.request");
    const { path, version } = scope.reviewed;
    const pkg = scope.view.pkg;
    const { installationId, generation, digest, actions } = pkg.installation;
    const transforms = actions.filter((id) => isPluginTextAction(pluginAction(pkg, id)));
    return {
      ...scope,
      transforms,
      read: (signal: AbortSignal) => this.#readSelected(scope.view, path, version, signal),
      transform: async (actionId: string, input: string, signal: AbortSignal) => {
        if (!transforms.includes(actionId)) reject("permission_denied");
        const checked = () => {
          scope.access();
          const current = this.#catalog.lookupAction(actor, workspace, installationId, actionId);
          if (
            current.installation.generation !== generation ||
            current.installation.digest !== digest ||
            !current.installation.actions.includes(actionId) ||
            current.installation.status !== "active"
          )
            reject("scope_changed");
          return current;
        };
        const value = await this.textTrial(
          actor,
          workspace,
          { draftId: installationId, revision: generation, digest, actionId, input },
          signal,
          checked,
          true,
        );
        return value.result;
      },
    };
  }
  async reviewModel(actor: PluginActor, workspace: string, request: PluginModelInput, signal: AbortSignal) {
    const scope = this.#modelScope(actor, workspace, request.runId, !!request.delegate);
    const { view } = scope;
    const verify = this.#beginReview(view, "modelApproval");
    const review = await this.#models.review(scope, request, signal);
    verify(review.kind === "review" ? review : undefined, () =>
      this.#modelScope(actor, workspace, request.runId, !!request.delegate),
    );
    if (review.kind === "review") view.modelApproval = review;
    return review;
  }

  sendModel(actor: PluginActor, cmd: Extract<PluginCommand, { type: "plugin.model.send" }>) {
    const { workspaceId, runId, handle, requestDigest, commandId } = cmd;
    const scope = this.#modelScope(actor, workspaceId, runId, !!this.#views.get(runId)?.modelApproval?.reviewer);
    const { view } = scope,
      approval = view.modelApproval;
    if (
      !approval ||
      approval.handle !== handle ||
      approval.requestDigest !== requestDigest ||
      approval.expiresAt <= this.#ctx.now()
    )
      reject("permission_denied");
    if (this.#jobs.size >= 16) reject("quota_exceeded");
    if (
      approval.reviewer &&
      Array.from(this.#jobs.values()).filter(
        ({ view }) =>
          view.run.model?.status === "sending" &&
          declaredCapabilities(pluginAction(view.pkg, view.run.actionId)).includes("agent.delegate"),
      ).length >= 2
    )
      reject("quota_exceeded");
    this.#models.reserve(scope, approval, commandId);
    const pending: PluginRun = { ...view.run, status: "running", model: { status: "sending", requestDigest } };
    this.#save(view.owner, pending, commandId);
    this.#ctx.repo.afterCommit(() => {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
      delete view.modelApproval;
      this.#jobs.set(runId, { controller, view });
      view.run = pending;
      void this.#models
        .send(scope, approval, signal, (completed) =>
          this.#progress(view, signal, { phase: "delivering", completed, total: pluginReviewMaxBytes }),
        )
        .then((model) => {
          if (this.#closed) return;
          this.#ctx.repo.write(() => {
            this.#models.finish(workspaceId, approval, model);
            if (this.#jobs.get(runId)?.controller !== controller || this.#views.get(runId) !== view) return;
            const updated: PluginRun = { ...pending, status: "succeeded", model };
            this.#save(view.owner, updated);
            this.#ctx.repo.afterCommit(() => {
              view.run = updated;
              this.#settled(runId);
            });
          });
        })
        .catch(() => this.#stop(runId))
        .finally(() => this.#broker.discard(handle));
    });
    return { runId, effectId: handle };
  }

  async reviewTest(actor: PluginActor, workspace: string, id: string, signal: AbortSignal) {
    const scope = this.#testReady(actor, workspace, id);
    const verify = this.#beginReview(scope.view, "testApproval");
    const review = await this.#tests.review(scope, signal);
    verify(review, () => this.#testReady(actor, workspace, id));
    const { handle, requestDigest, expiresAt, snapshot } = review;
    scope.view.testApproval = { handle, requestDigest, expiresAt, snapshot };
    return review;
  }

  async recheckTest(actor: PluginActor, workspace: string, id: string, signal: AbortSignal) {
    if (!this.visibleToCaller(actor, workspace, id)) reject("not_found");
    const task = this.#views.get(id)?.run.task;
    if (task?.status !== "passed" && task?.status !== "failed") return;
    const scope = this.#selectedScope(actor, workspace, id, "task.run");
    const check = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const same = await this.#tests.matches(scope, task.snapshot, check).catch((error) => {
      if (error instanceof Error && "code" in error && error.code === "scope_changed") return false;
      throw error;
    });
    check.throwIfAborted();
    scope.access();
    if (!same && scope.view.run === scope.run) {
      const stale: PluginRun = { ...scope.run, task: { status: "stale", snapshot: task.snapshot } };
      this.#ctx.repo.write(() => {
        this.#save(scope.view.owner, stale);
        this.#ctx.repo.afterCommit(() => {
          scope.view.run = stale;
        });
      });
    }
  }

  startTest(actor: PluginActor, cmd: Extract<PluginCommand, { type: "plugin.task.start" }>) {
    const { workspaceId, runId, handle, requestDigest, commandId } = cmd;
    const scope = this.#testReady(actor, workspaceId, runId);
    const { view } = scope;
    const approval = view.testApproval;
    if (
      !approval ||
      approval.handle !== handle ||
      approval.requestDigest !== requestDigest ||
      approval.expiresAt <= this.#ctx.now()
    )
      reject("permission_denied");
    if (this.#jobs.size >= 16) reject("quota_exceeded");
    const { snapshot } = approval;
    const pending: PluginRun = { ...view.run, status: "running", task: { status: "checking", snapshot } };
    this.#save(actor.id, pending, commandId);
    this.#ctx.repo.afterCommit(() => {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(55000)]);
      delete view.testApproval;
      this.#jobs.set(runId, { view, controller });
      view.run = pending;
      const update = (task: PluginTask, done = true) => {
        if (this.#closed || this.#jobs.get(runId)?.controller !== controller || this.#views.get(runId) !== view) return;
        const next: PluginRun = { ...pending, task, status: done ? "succeeded" : "running" };
        this.#ctx.repo.write(() => {
          this.#save(actor.id, next);
          this.#ctx.repo.afterCommit(() => {
            view.run = next;
            if (done) this.#settled(runId);
          });
        });
      };
      void this.#scripts
        .run(view, signal, () => {
          scope.access();
          return this.#tests.execute(scope, approval, actor.session, signal, (status) =>
            update({ status, snapshot }, false),
          );
        })
        .then(
          (passed) =>
            update(passed ? { status: "passed", snapshot, exitCode: 0 } : { status: "failed", snapshot, exitCode: 1 }),
          (error) => {
            if (error instanceof Error && "code" in error && error.code === "scope_changed")
              return update({ status: "stale", snapshot });
            const issue =
              signal.aborted && !controller.signal.aborted
                ? "timeout"
                : error instanceof StagedTestError
                  ? error.issue
                  : undefined;
            update({ status: "unavailable", snapshot, ...(issue ? { issue } : {}) });
          },
        )
        .catch(() => this.#stop(runId))
        .finally(() => this.#broker.discard(handle));
    });
    return { runId };
  }

  #editIntent(view: ActiveView, patch: PluginPatch) {
    return {
      capability: "workspace.patch.apply" as const,
      purpose: view.run.actionId,
      resource: patch.path,
      version: patch.version,
      payloadDigest: digestOf(pluginCanonicalJson([view.input, patch.path, patch.version, patch.before, patch.after])),
      dataClass: "workspace" as const,
    };
  }

  applyPatch(actor: PluginActor, cmd: Extract<PluginCommand, { type: "plugin.patch.apply" }>) {
    const { workspaceId, runId, handle, requestDigest, commandId } = cmd;
    const view = this.#views.get(runId);
    const patch = view?.run.suggestion;
    const approval = patch?.approval;
    const write = this.#ctx.options.applySelectedEdit;
    const saved = this.#ctx.repo.plugins.record(workspaceId, "run", runId);
    const last = saved?.data as PluginRun | undefined;
    if (
      !view ||
      view.lease?.released ||
      !patch ||
      !approval ||
      !write ||
      this.#closed ||
      actor.kind !== "operator" ||
      actor.readOnly ||
      view.preview ||
      view.run.mode !== "read" ||
      view.run.workspaceId !== workspaceId ||
      view.session !== actor.session ||
      view.owner !== actor.id ||
      saved?.owner !== actor.id ||
      last?.status !== "succeeded" ||
      last.diagnostic ||
      last.patchStatus ||
      last.generation !== view.run.generation ||
      view.run.status !== "succeeded" ||
      view.run.patchStatus ||
      approval.handle !== handle ||
      requestDigest !== approval.requestDigest ||
      approval.expiresAt <= this.#ctx.now() ||
      this.#jobs.has(runId)
    )
      reject("permission_denied");
    if (this.#jobs.size >= 16) reject("quota_exceeded");
    const live = this.#access(view);
    const intent = this.#editIntent(view, patch);
    const effect = { workspace: workspaceId, owner: actor.id, kind: "effect" as const, id: handle };
    const record = {
      runId,
      commandId,
      requestDigest,
      createdAt: this.#ctx.now(),
      capability: intent.capability,
      generation: view.run.generation,
      installationId: view.run.installationId,
    };
    this.#ctx.repo.plugins.saveRecord({ ...effect, data: { ...record, status: "applying" } }, true);
    const pending: PluginRun = { ...view.run, patchStatus: "applying", status: "running" };
    this.#save(view.owner, pending, commandId);
    this.#ctx.repo.afterCommit(() => {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
      this.#jobs.set(runId, { view, controller });
      view.run = pending;
      const check = () => {
        signal.throwIfAborted();
        if (
          this.#closed ||
          this.#views.get(runId) !== view ||
          this.#jobs.get(runId)?.controller !== controller ||
          approval.expiresAt <= this.#ctx.now() ||
          this.#access(view).scope.policyEpoch !== live.scope.policyEpoch
        )
          reject("scope_changed");
      };
      const finish = (status: "applied" | "declined" | "unknown") => {
        if (this.#closed) return;
        const current = this.#jobs.get(runId)?.controller === controller;
        this.#ctx.repo.write(() => {
          this.#ctx.repo.plugins.saveRecord({ ...effect, data: { ...record, status } });
          if (!current) {
            // Cancellation can race the final rename. Preserve the decision even
            // after a view was discarded, without bringing the frame back.
            const record = this.#ctx.repo.plugins.record(workspaceId, "run", runId);
            const saved = record?.data as PluginRun | undefined;
            if (record && saved?.patchStatus === "applying")
              this.#save(record.owner, { ...saved, patchStatus: status });
            return;
          }
          const { approval: _used, ...suggestion } = patch;
          const result: PluginRun = { ...pending, status: "succeeded", patchStatus: status, suggestion };
          this.#save(view.owner, result);
          this.#ctx.repo.afterCommit(() => {
            view.run = result;
            this.#settled(runId);
          });
        });
      };
      const apply = async () => {
        check();
        this.#broker.decide(handle, requestDigest, { kind: "human", authorized: true, session: actor.session }, true);
        await this.#broker.consume(
          handle,
          () => this.#access(view),
          intent,
          () => write(workspaceId, patch, live.action.uses.includes("workspace.diff.read"), check, signal),
        );
      };
      void apply()
        .then(
          () => finish("applied"),
          (error) => {
            const code = error instanceof Error && "code" in error ? error.code : undefined;
            finish(
              code === "scope_changed" ||
                code === "consent_expired" ||
                code === "permission_denied" ||
                code === "file_conflict"
                ? "declined"
                : "unknown",
            );
          },
        )
        .catch(() => this.#stop(runId))
        .finally(() => this.#broker.discard(handle));
    });
    return { runId, effectId: handle };
  }

  async #execute(view: ActiveView, event?: ScriptEvent) {
    const { runId, workspaceId, installationId } = view.run;
    const controller = new AbortController();
    this.#jobs.set(runId, { controller, view });
    const current = () => this.#jobs.get(runId)?.controller === controller;
    const timeout = setTimeout(
      () => controller.abort(),
      view.run.serviceExpiresAt
        ? Math.max(0, view.expires - this.#ctx.now())
        : view.automation
          ? Math.max(0, Math.min(15000, view.expires - this.#ctx.now()))
          : pluginAction(view.pkg, view.run.actionId).entries[0]?.kind === "host"
            ? 30000
            : 15000,
    );
    // Long-lived calls recheck live authority even without output.
    const recheck = view.run.serviceExpiresAt
      ? setInterval(() => {
          try {
            checkSystemTrust(this.#ctx, this.#valid(view), view.pkg);
          } catch {
            controller.abort();
          }
        }, 5000)
      : undefined;
    recheck?.unref();
    let unwatchViewer: (() => void) | undefined;
    const priorFlags = view.flags;
    let rendering: PluginActor | undefined;
    let release: (() => void) | undefined;
    try {
      if (view.pkg.script) {
        const actor = this.#valid(view);
        if (view.viewer && actor.browserSession) {
          // The operator trying an Agent's sample owns this interaction only.
          // Keep the original frame and its own source watch available on logout.
          unwatchViewer = this.#ctx.watchBrowser(actor.browserSession, () => {
            if (!current()) return;
            controller.abort();
            this.#settled(runId);
            const previous = this.#views.get(runId);
            if (previous) this.#ctx.repo.write(() => this.#save(previous.owner, previous.run));
          });
          if (!current()) return;
          controller.signal.addEventListener("abort", unwatchViewer, { once: true });
        }
        if (pluginAction(view.pkg, view.run.actionId).entries[0]?.kind !== "host")
          release = await this.#scripts.acquire(view, controller.signal);
        if (!current()) return;
        controller.signal.throwIfAborted();
        this.#valid(view);
      }
      this.#ctx.repo.write(() => this.#save(view.owner, { ...view.run, status: "running" }));
      if (view.reviewed) {
        if (view.reviewed.files?.length) {
          const versions = new Map(view.reviewed.files.map((file) => [file.path, file.version]));
          view.selectedFiles = await this.#readSelectedFiles(
            view,
            view.reviewed.files.map((file) => file.path),
            versions,
            controller.signal,
          );
          const file = view.selectedFiles[0];
          if (!file) reject("scope_changed");
          view.selected = file;
        } else {
          const { path, version } = view.reviewed;
          view.selected = await this.#readSelected(view, path, version, controller.signal);
          view.selectedFiles = [view.selected];
        }
      }
      if (!event && view.run.mode === "sample") view.files = pluginSampleChanges;
      else if (!event && pluginAction(view.pkg, view.run.actionId).uses.includes("workspace.changes.read")) {
        const intent = {
          capability: "workspace.changes.read" as const,
          purpose: view.run.actionId,
          resource: workspaceId,
          version: view.pkg.installation.digest,
          payloadDigest: digestOf(JSON.stringify([view.input, view.prefs, view.paths ? [...view.paths] : null])),
          dataClass: "workspace" as const,
        };
        const { handle } = this.#broker.issue(this.#access(view), intent);
        view.files = await this.#broker.consume(
          handle,
          () => this.#access(view),
          intent,
          () => this.#ctx.options.readChanges(workspaceId, controller.signal),
        );
        const paths = view.paths;
        if (paths)
          view.files = view.files.filter((file) => paths.has(file.path) && (!view.reviewed || file.area === "staged"));
      }
      if (!current()) return;
      controller.signal.throwIfAborted();
      const actor = this.#valid(view);
      if (view.files.length > 1000 || Buffer.byteLength(JSON.stringify(view.files)) > 1024 * 1024)
        reject("quota_exceeded");
      const action = pluginAction(view.pkg, view.run.actionId);
      if (action.uses.includes("workspace.directory.read")) {
        if (view.run.mode === "sample" || view.preview) {
          view.tree = syntheticTree();
        } else {
          const root = this.#ctx.options.workspaceRoot?.(workspaceId);
          if (!root) reject("unsupported_channel");
          const fileOps = this.#ctx.options.fileOps;
          if (!fileOps) reject("unsupported_channel");
          const snapshot = await fileOps.readWorkspaceTree(root, {
            maxFiles: 5000,
            maxDepth: 10,
            signal: controller.signal,
          });
          view.tree = {
            files: snapshot.tree.files,
            truncated: snapshot.tree.truncated,
            digest: snapshot.etag,
          };
        }
        this.#valid(view);
      }
      if (!view.preview) rendering = actor;
      if (view.pkg.script) {
        const program = loadProgram(this.#ctx.repo.plugins, workspaceId, installationId, view.pkg.script);
        const updated = await this.#script(view, program, controller.signal, event);
        if (!current()) return;
        this.#valid(view);
        view.run = updated;
      } else view.run = this.#render(view);
      rendering = undefined;
      this.#ctx.repo.write(() => {
        this.#commitState(view);
        if (event && view.pkg.script && view.preferenceRevisions) {
          const live = this.#valid(view);
          if (live.kind !== "operator" || live.readOnly || live.id !== view.owner) reject("permission_denied");
          const revisions = new Map(view.preferenceRevisions);
          for (const key of view.pkg.script.flagKeys ?? []) {
            const next = view.flags[key];
            if (next === undefined || next === priorFlags[key]) continue;
            const revision = updatePreference(
              this.#ctx.repo.plugins,
              view.pkg,
              live.id,
              key,
              revisions.get(key) ?? 0,
              next,
            );
            revisions.set(key, revision);
          }
          view.preferenceRevisions = revisions;
        }
        if (!view.preview) this.#catalog.report(actor, view.pkg, true);
        this.#save(view.owner, view.run);
        this.#ctx.repo.afterCommit(() => {
          delete view.viewer;
          this.#retain(view);
        });
      });
    } catch (error) {
      if (!current()) return;
      if (error instanceof ServiceStopped && view.run.serviceExpiresAt && view.run.systemCall === "invoking") {
        this.#ctx.repo.write(() => this.#save(view.owner, { ...view.run, status: "cancelled", systemCall: "stopped" }));
        return;
      }
      const reason = error instanceof Error ? ("code" in error ? error.code : error.message) : null;
      const code =
        controller.signal.aborted || reason === "runner_timeout"
          ? "runner_timeout"
          : reason === "quota_exceeded" ||
              reason === "interrupted" ||
              reason === "state_conflict" ||
              reason === "isolation_unavailable" ||
              reason === "permission_denied" ||
              reason === "scope_changed" ||
              reason === "generation_conflict"
            ? reason
            : "health_failed";
      this.#ctx.repo.write(() => {
        this.#save(view.owner, { ...view.run, status: "failed", diagnostic: { code, retry: "refresh" } });
        if (rendering && !controller.signal.aborted && (code === "health_failed" || error instanceof ScriptBudgetError))
          this.#catalog.report(rendering, view.pkg, false);
      });
    } finally {
      release?.();
      clearInterval(recheck);
      clearTimeout(timeout);
      unwatchViewer?.();
      if (current()) this.#settled(runId);
    }
  }

  /** Constrained turns see only their active views. Direct turns retain
   * their own history. Check the draft too for samples from older Hosts. */
  visibleToCaller(actor: PluginActor, workspace: string, id: string) {
    if (!actor.deviceGrant && !actor.upstream) {
      if (actor.kind !== "agent") return true;
      const store = this.#ctx.repo.plugins;
      if (store.record(workspace, "runScope", id)) return false;
      const record = store.record(workspace, "run", id);
      if (record?.owner !== actor.id) return false;
      const run = record.data as PluginRun;
      return run.mode !== "sample" || this.#ctx.mayReadDraft(actor, workspace, run.installationId);
    }
    const view = this.#views.get(id) ?? this.#jobs.get(id)?.view;
    return (
      !!view &&
      view.owner === actor.id &&
      view.session === actor.session &&
      view.run.workspaceId === workspace &&
      (!actor.deviceGrant ||
        (!view.preview && view.run.installationId === "builtin-changes-ranking" && view.run.actionId === "open"))
    );
  }
  inspect(actor: PluginActor, workspace: string, id: string): PluginRun {
    if (!this.visibleToCaller(actor, workspace, id)) reject("not_found");
    const stored = this.#ctx.repo.plugins.record(workspace, "run", id);
    if (!stored || !this.#ctx.mayInspect(actor, stored.owner)) reject("not_found");
    const job = this.#jobs.get(id);
    const active = this.#views.get(id) ?? (job?.view.draining ? job.view : undefined);
    const now = this.#ctx.now();
    if (active && expired(active, now)) {
      this.#expire([active]);
      const saved = this.#ctx.repo.plugins.record(workspace, "run", id)?.data as PluginRun | undefined;
      if (saved?.model || saved?.pull?.status === "confirmed" || (active.draining && saved?.status === "cancelled"))
        return saved;
      if (active.draining && saved?.status === "succeeded")
        return { ...saved, diagnostic: { code: "stale_frame", retry: "refresh" } };
      return { ...(stored.data as PluginRun), status: "failed", diagnostic: { code: "stale_frame", retry: "refresh" } };
    }
    if (
      job?.progress &&
      !job.view.lease?.released &&
      (stored.data as PluginRun).status === "running" &&
      job.view.run.workspaceId === workspace &&
      actor.id === job.view.owner
    ) {
      this.#valid(job.view);
      return { ...job.view.run, status: "running", progress: job.progress };
    }
    const view = this.#views.get(id);
    if (view && !view.lease?.released && view.run.workspaceId === workspace) {
      const saved = stored.data as PluginRun;
      if (saved.pull?.status === "confirmed" && view.run.pull?.status === "unknown") {
        this.#valid(view);
        if (view.owner === actor.id) return { ...view.run, pull: saved.pull };
      }
      const projection: PluginRun =
        saved.status === "succeeded"
          ? view.run
          : { ...view.run, status: saved.status, ...(saved.diagnostic ? { diagnostic: saved.diagnostic } : {}) };
      // Synthetic samples hold no session resources. An authorized human may
      // inspect one after the originating Agent turn has ended.
      if (actor.kind === "operator" && view.preview && view.run.mode === "sample" && view.expires > this.#ctx.now()) {
        this.#catalog.guard(actor, view.pkg);
        return projection;
      }
      this.#valid(view);
      if (view.owner === actor.id || (view.preview && view.run.mode === "sample")) return projection;
    }
    const run = stored.data as PluginRun;
    if (run.pull?.status === "confirmed" || run.model) return run;
    if (run.status === "succeeded") return { ...run, diagnostic: { code: "stale_frame", retry: "refresh" } };
    return run;
  }

  input(actor: PluginActor, cmd: Extract<PluginCommand, { type: "plugin.input" }>) {
    if (!this.visibleToCaller(actor, cmd.workspaceId, cmd.instance)) reject("not_found");
    const view = this.#views.get(cmd.instance);
    if (!view || view.draining || view.lease?.released || view.run.workspaceId !== cmd.workspaceId || !view.run.frame)
      reject("stale_frame");
    if (
      view.owner !== actor.id &&
      !(view.preview && view.run.mode === "sample" && this.#ctx.mayInspect(actor, view.owner))
    )
      reject("not_found");
    if (actor.kind !== "operator" || !view.preview || view.run.mode !== "sample") this.#valid(view);
    else if (view.expires <= this.#ctx.now() || view.issuedAt > this.#ctx.now()) reject("stale_frame");
    if (view.preview) this.#catalog.guard(actor, view.pkg);
    const item = resolvePluginInput(view.run.frame, cmd);
    if (!item) reject("stale_frame");
    if (view.pkg.script) {
      const slot = view.bindings?.slots.get(cmd.event);
      if (!slot || !view.bindings || this.#jobs.has(cmd.instance)) reject("stale_frame");
      if (this.#jobs.size >= 16) reject("quota_exceeded");
      const event = {
        slot,
        expected: view.bindings.expected,
        ...(cmd.value === undefined ? {} : { value: cmd.value }),
      };
      if (actor.id !== view.owner && item.kind === "input") reject("permission_denied");
      const next = { ...view, expires: this.#ctx.now() + 300000 };
      if (actor.id !== view.owner) next.viewer = { id: actor.id, session: actor.session };
      else delete next.viewer;
      this.#save(view.owner, { ...view.run, status: "queued" }, cmd.commandId);
      this.#ctx.repo.afterCommit(() => {
        void this.#execute(next, event);
      });
      return { runId: view.run.runId };
    }
    if (item.kind !== "toggle" || item.key !== "includeTests" || typeof cmd.value !== "boolean") reject("stale_frame");
    const prefs = { ...view.prefs, includeTests: cmd.value };
    const next = { ...view, prefs, expires: this.#ctx.now() + 300000 };
    next.run = this.#render(next);
    this.#save(next.owner, next.run, cmd.commandId);
    this.#ctx.repo.afterCommit(() => this.#retain(next));
    return { runId: next.run.runId };
  }

  /** The invoking client owns the frame. A close is distinct from a request to
   * cancel work. Keep an in-flight operation alive through its final receipt. */
  release(
    actor: PluginActor,
    { workspaceId, runId, lease, commandId }: Extract<PluginCommand, { type: "plugin.view.release" }>,
  ) {
    if (!this.visibleToCaller(actor, workspaceId, runId)) reject("not_found");
    const view = this.#views.get(runId) ?? this.#jobs.get(runId)?.view;
    if (!view) {
      if (this.#ctx.repo.plugins.record(workspaceId, "run", runId)?.owner !== actor.id) reject("not_found");
      return { runId };
    }
    if (
      view.run.workspaceId !== workspaceId ||
      view.owner !== actor.id ||
      view.session !== actor.session ||
      view.lease?.id !== lease
    )
      reject("not_found");
    const token = view.lease;
    if (actor.kind === "operator" && !view.preview)
      updateTrace(this.#ctx.repo.plugins, actor.id, view.run, { release: commandId });
    this.#ctx.repo.afterCommit(() => {
      token.released = true;
      if (!this.#jobs.has(runId)) this.#stop(runId);
    });
    return { runId };
  }

  #settled(id: string) {
    const job = this.#jobs.get(id);
    this.#jobs.delete(id);
    if (job?.view.lease?.released || !this.#views.has(id)) this.#stop(id);
  }

  cancel(actor: PluginActor, workspace: string, id: string) {
    if (!this.visibleToCaller(actor, workspace, id)) reject("not_found");
    const record = this.#ctx.repo.plugins.record(workspace, "run", id);
    if (!record || !this.#ctx.mayInspect(actor, record.owner)) reject("not_found");
    const run = record.data as PluginRun;
    if (run.serviceExpiresAt) reject("permission_denied");
    if (run.status !== "cancelled" && run.status !== "outcome_unknown")
      this.#save(record.owner, { ...run, status: "cancelled" });
    this.#ctx.repo.afterCommit(() => this.#stop(id));
    return { runId: id };
  }

  revokeTool(workspace: string, installation: string, action: string, agent: string) {
    const views = new Set([...this.#views.values(), ...Array.from(this.#jobs.values(), (job) => job.view)]);
    for (const view of views) {
      if (
        !view.preview &&
        view.owner === `agent:${agent}` &&
        view.run.workspaceId === workspace &&
        view.run.installationId === installation &&
        view.run.actionId === action
      )
        this.#endAccess(view, "revoked");
    }
  }

  cancelAutomation(workspace: string, authorizationId?: string) {
    const matches = (view: ActiveView) =>
      view.run.workspaceId === workspace &&
      !!view.automation &&
      (!authorizationId || view.automation.authorizationId === authorizationId);
    const views = [...this.#views.values(), ...Array.from(this.#jobs.values(), (job) => job.view)].filter(matches);
    this.#expire(views);
  }

  #stop(id: string) {
    this.#jobs.get(id)?.controller.abort();
    this.#jobs.delete(id);
    this.#views.delete(id);
    this.#unwatch(id);
    this.#broker.revoke((scope) => scope.run === id);
  }

  #freeze(view: ActiveView) {
    // Keep the projected frame/result, never an executable callback or its inputs.
    delete view.bindings;
    delete view.preferenceRevisions;
    delete view.reviewed;
    delete view.selected;
    delete view.selectedFiles;
    delete view.tree;
    delete view.state;
    delete view.paths;
    view.input = null;
    view.files = [];
    view.flags = {};
    view.prefs = {};
  }

  #drain(view: ActiveView, next: PluginPackage, now: number): Drain | undefined {
    const { generation, digest } = next.installation;
    const { actionId } = view.run;
    if (
      view.preview ||
      view.automation ||
      expired(view, now) ||
      (view.draining?.generation ?? view.run.generation) !== generation - 1 ||
      view.pkg.installation.origin !== next.installation.origin ||
      view.pkg.updateScope !== next.updateScope ||
      !next.installation.actions.includes(actionId)
    )
      return;
    const action = pluginAction(view.pkg, actionId);
    const grant = pluginAction(next, actionId);
    if (
      action.effects.some((effect) => effect !== "read") ||
      action.optionalUses.length ||
      action.uses.includes("workspace.patch.propose") ||
      action.uses.some((cap) => !grant.uses.includes(cap)) ||
      this.#catalog.unavailableActions(next).includes(actionId)
    )
      return;
    const draining = { since: now, generation, digest };
    try {
      this.#valid({ ...view, draining });
      return draining;
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
    }
  }

  /** Run inside the activation transaction, after saving the new pointer.
   * No in-memory state changes if activation or its receipt rolls back. */
  replace(next: PluginPackage) {
    const { workspaceId, installationId } = next.installation;
    this.#retire(workspaceId, installationId, "installed", next);
  }

  invalidate(workspace: string, installation: string, scope: "installed" | "previews" | "all" = "installed") {
    this.#retire(workspace, installation, scope);
  }

  #retire(workspace: string, installation: string, scope: "installed" | "previews" | "all", next?: PluginPackage) {
    const now = this.#ctx.now();
    const affected = new Map(this.#views);
    for (const [id, job] of this.#jobs) affected.set(id, job.view);
    for (const [id, view] of affected) {
      if (view.run.workspaceId !== workspace || view.run.installationId !== installation) continue;
      if (view.preview ? scope === "installed" : scope === "previews") continue;
      const busy = this.#jobs.has(id);
      const pending = this.#pendingJob(workspace, id);
      // Only an initial read already past admission can finish. A callback,
      // follow-up effect or queued job may not start against the old package.
      const eligible = !busy || (pending?.run.status === "running" && !this.#views.has(id));
      const draining = next && eligible ? this.#drain(view, next, now) : undefined;
      if (draining) {
        this.#ctx.repo.afterCommit(() => {
          view.draining = draining;
          view.expires = Math.min(view.expires, now + 30000);
          if (!busy) this.#freeze(view);
          this.#scheduleExpiry(view.expires);
        });
      } else if (next && view.draining && expired(view, this.#ctx.now())) {
        // Activation won the race with the timer. Persist the same expiry
        // with this activation before dropping the view after commit.
        this.#endAccess(view, "expired");
      } else {
        if (pending) this.#save(pending.owner, { ...pending.run, status: "cancelled" });
        this.#ctx.repo.afterCommit(() => this.#stop(id));
      }
    }
    this.#ctx.repo.afterCommit(() => {
      for (const [id, selection] of this.#selections) {
        const [, , ws, installed] = JSON.parse(selection.scope);
        if (scope !== "previews" && ws === workspace && installed === installation) this.#dropSelection(id);
      }
    });
  }

  /** Retire only live resources authorized by a withdrawn policy, including
   * uninstalled drafts that still have a synthetic preview. */
  withdraw(test: (pkg: PluginPackage, owner: string) => boolean) {
    const affected = new Map(this.#views);
    for (const [id, job] of this.#jobs) affected.set(id, job.view);
    for (const view of affected.values()) if (test(view.pkg, view.owner)) this.#endAccess(view, "revoked");
  }
  previewRevisions(workspace: string, id: string) {
    return [...this.#views.values(), ...Array.from(this.#jobs.values(), (job) => job.view)]
      .filter((view) => view.preview && view.run.workspaceId === workspace && view.run.installationId === id)
      .map((view) => view.run.generation);
  }
  #scheduleCleanup(delay: number) {
    clearTimeout(this.#cleanup);
    this.#cleanup = setTimeout(() => {
      if (this.#closed) return;
      const now = this.#ctx.now();
      let next = 6 * 60 * 60_000;
      try {
        const live = new Set([...this.#views.keys(), ...this.#jobs.keys()]);
        const more = this.#ctx.repo.write(() => this.#ctx.repo.plugins.collectRuns(now, now - 30 * 86400_000, live));
        if (more) next = 1000;
      } catch {
        // Roll back the whole batch. Maintenance must not stop the Host.
        next = 15 * 60_000;
      }
      this.#scheduleCleanup(next);
    }, delay);
    this.#cleanup.unref();
  }

  recover() {
    this.#scheduleCleanup(60_000);
    this.#pulls.recover();
    const runs = this.#ctx.repo.plugins.pending("run");
    const interrupted = runs.some((r) => (r.data as PluginRun).patchStatus === "applying");
    const effects = interrupted ? this.#ctx.repo.plugins.records("effect") : this.#ctx.repo.plugins.pending("effect");
    const patches = new Map<string, "applied" | "declined">();
    for (const entry of effects) {
      const data = entry.data as { status: string; capability: string; runId: string };
      if (data.capability === "workspace.patch.apply" && (data.status === "applied" || data.status === "declined"))
        patches.set(JSON.stringify([entry.workspace, entry.owner, data.runId]), data.status);
      if (
        (data.capability === "workspace.patch.apply" ||
          data.capability === "model.request" ||
          data.capability === "agent.delegate") &&
        data.status === "applying"
      ) {
        this.#ctx.repo.write(() =>
          this.#ctx.repo.plugins.saveRecord({ ...entry, data: { ...data, status: "unknown" } }),
        );
      }
    }
    for (const record of runs) {
      const run = record.data as PluginRun;
      if (run.model?.status === "sending") {
        const requestDigest = run.model.requestDigest;
        this.#ctx.repo.write(() =>
          this.#save(record.owner, {
            ...run,
            status: "outcome_unknown",
            model: { status: "unknown", requestDigest },
            diagnostic: { code: "outcome_unknown", retry: "none" },
          }),
        );
      } else if (run.pull?.status === "submitting") {
        this.#ctx.repo.write(() =>
          this.#save(record.owner, {
            ...run,
            status: "outcome_unknown",
            pull: { status: "unknown" },
            diagnostic: { code: "outcome_unknown", retry: "reconcile" },
          }),
        );
      } else if (run.patchStatus === "applying") {
        const terminal = patches.get(JSON.stringify([record.workspace, record.owner, run.runId]));
        if (terminal) {
          this.#ctx.repo.write(() =>
            this.#save(record.owner, {
              ...run,
              status: run.status === "cancelled" ? "cancelled" : "succeeded",
              patchStatus: terminal,
            }),
          );
          continue;
        }
        this.#ctx.repo.write(() =>
          this.#save(record.owner, {
            ...run,
            status: "outcome_unknown",
            patchStatus: "unknown",
            diagnostic: { code: "outcome_unknown", retry: "reconcile" },
          }),
        );
      } else if (run.serviceExpiresAt && ["queued", "running", "awaitingUser"].includes(run.status)) {
        // A service owns an external lease for its whole lifetime. A Host
        // restart tears down the process, but it cannot prove whether the
        // service performed an effect before the pipe disappeared. Preserve
        // that uncertainty so the operator gets reconciliation guidance
        // instead of a misleading ordinary failure.
        this.#ctx.repo.write(() =>
          this.#save(record.owner, {
            ...run,
            status: "outcome_unknown",
            systemCall: "stopped",
            diagnostic: { code: "outcome_unknown", retry: "reconcile" },
          }),
        );
      } else if (["queued", "running", "awaitingUser"].includes(run.status)) {
        this.#ctx.repo.write(() =>
          this.#save(record.owner, { ...run, status: "failed", diagnostic: { code: "interrupted", retry: "refresh" } }),
        );
      }
    }
  }

  activeResources() {
    let callbacks = 0;
    for (const view of this.#views.values()) callbacks += view.bindings?.slots.size ?? 0;
    return {
      views: this.#views.size,
      callbacks,
      jobs: this.#jobs.size,
      selections: this.#selections.size,
      deviceWatches: Array.from(this.#sourceWatches.values()).filter((watch) => watch.device).length,
      sourceWatches: this.#sourceWatches.size,
      leases: this.#broker.outstanding,
      expiryTimers: Number(Number.isFinite(this.#deadline)),
    };
  }

  close() {
    this.#closed = true;
    this.#trialLifetime.abort();
    this.#deadline = Number.POSITIVE_INFINITY;
    clearTimeout(this.#cleanup);
    clearTimeout(this.#expiry);
    for (const id of this.#jobs.keys()) this.#stop(id);
    this.#views.clear();
    this.#selections.clear();
    for (const watch of this.#sourceWatches.values()) watch.close();
    this.#sourceWatches.clear();
    this.#broker.revoke(() => true);
  }
}
