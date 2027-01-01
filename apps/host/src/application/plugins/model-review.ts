import {
  type PluginInstallation,
  type PluginModelAccount,
  type PluginModelInput,
  PluginModelReview,
  type PluginModelState,
  PluginModelUsage,
  type PluginReviewer,
  type PluginRun,
  pluginReviewContent,
  pluginReviewMaxBytes,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import { checkCapability, type PluginAccess, type PluginBroker } from "./access.ts";
import { digestOf } from "./build.ts";
import { type PluginContext, reject } from "./context.ts";
import { reviewProgress } from "./review-progress.ts";
import type { SelectedFile } from "./scripts.ts";

export type ModelApproval = Extract<PluginModelReview, { kind: "review" }>;
export type HookApproval = Extract<PluginModelReview, { kind: "hook" }>;
export type ProviderLookup = (installationId: string) => PluginInstallation | undefined;
export interface ModelConnector {
  /** Scope account discovery and every later dispatch to the same actor and Host catalog. */
  forProviders?(lookup: ProviderLookup): ModelConnector;
  delegate?: {
    reviewer: PluginReviewer;
    run(turn: { content: string; signal: AbortSignal; complete: () => Promise<string> }): Promise<string>;
  };
  accounts(): PluginModelAccount[];
  checkAccount(account: PluginModelAccount): void;
  routes(
    account: PluginModelAccount,
    signal: AbortSignal,
    check: () => void,
    purpose: "discover" | "verify",
  ): Promise<string[]>;
  safe(text: string, account?: PluginModelAccount): boolean;
  send(
    request: ModelApproval,
    signal: AbortSignal,
    beforeSend: () => void,
    onBytes: (received: number) => void,
  ): Promise<{ answer: string; usage?: PluginModelUsage }>;
}
type Scope = {
  provider: ProviderLookup;
  run: PluginRun;
  access: () => PluginAccess;
  read: (signal: AbortSignal) => Promise<SelectedFile>;
  transforms: string[];
  hooks: string[];
  eventHooks: string[];
  responseHooks: string[];
  usageHooks: string[];
  callback: (
    stage: "onEvent" | "onResponse" | "onUsage",
    actionId: string,
    input: unknown,
    requestDigest: string,
    check: () => void,
    signal: AbortSignal,
  ) => Promise<unknown>;
  hookIdentity: (actionId: string) => Pick<HookApproval, "binding" | "principal">;
  takeHook: (id: string, requestDigest: string) => Promise<string>;
  transform: (actionId: string, input: string, signal: AbortSignal) => Promise<string>;
};
type Callbacks = NonNullable<ModelApproval["callbacks"]>;
type Received = Extract<PluginModelState, { status: "received" }>;
function callbackIdentity(
  scope: Scope,
  { onEvent, onResponse, onUsage }: Pick<Callbacks, "onEvent" | "onResponse" | "onUsage">,
) {
  if (
    (onEvent && !scope.eventHooks.includes(onEvent)) ||
    (onResponse && !scope.responseHooks.includes(onResponse)) ||
    (onUsage && !scope.usageHooks.includes(onUsage))
  )
    reject("permission_denied");
  const actionId = onEvent ?? onResponse ?? onUsage;
  if (!actionId) reject("permission_denied");
  // All callbacks on this request belong to the same installation and trust group.
  return scope.hookIdentity(actionId);
}
function checkCallbacks(scope: Scope, callbacks: ModelApproval["callbacks"]) {
  if (!callbacks) return;
  const live = callbackIdentity(scope, callbacks);
  if (live.binding !== callbacks.binding || live.principal !== callbacks.principal) reject("scope_changed");
}
function callbackKey(c: ModelApproval["callbacks"]) {
  return c && [c.onEvent, c.onResponse, c.onUsage, c.binding, c.principal];
}
type Effect = {
  status: "applying" | "completed" | "declined" | "unknown";
  runId: string;
  capability: "model.request" | "agent.delegate";
  requestDigest: string;
  generation: number;
  installationId: string;
  commandId: string;
  createdAt: number;
};

// Never hand the guest a model, credential, transport or callback. A human
// builds one exact message from reviewed lines of the already selected diff.
export class ModelReviews {
  readonly #ctx: PluginContext;
  readonly #broker: PluginBroker;
  #usageInFlight = 0;
  constructor(ctx: PluginContext, broker: PluginBroker) {
    this.#ctx = ctx;
    this.#broker = broker;
  }
  #port(scope: Scope) {
    const connector = this.#ctx.options.models;
    if (!connector) reject("isolation_unavailable");
    return connector.forProviders?.(scope.provider) ?? connector;
  }
  #intent(run: PluginRun, request: Omit<ModelApproval, "handle" | "requestDigest" | "expiresAt">) {
    const { account, version, from, to, content, model, outputTokens, calls, transform, reviewer } = request;
    return {
      capability: request.reviewer ? ("agent.delegate" as const) : ("model.request" as const),
      purpose: run.actionId,
      resource: JSON.stringify([version, from, to]),
      version,
      recipient: account.recipient,
      account: account.id,
      payloadDigest: digestOf(
        // Validation can reorder object properties. Bind the same ordered fields on issue and consume.
        JSON.stringify([
          account.revision,
          model,
          content,
          outputTokens,
          calls,
          callbackKey(request.callbacks),
          reviewer && [reviewer.runtime, reviewer.version, reviewer.revision, reviewer.role],
          transform && [
            transform.actionId,
            transform.required,
            transform.status,
            transform.sourceDigest,
            transform.excerpt,
            transform.hook && [transform.hook.runId, transform.hook.binding],
          ],
        ]),
      ),
      dataClass: "workspace" as const,
    };
  }
  async review(scope: Scope, input: PluginModelInput, cancel: AbortSignal): Promise<PluginModelReview> {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(10000)]);
    const check = () => {
      signal.throwIfAborted();
      const live = scope.access();
      checkCapability(live, input.delegate ? "agent.delegate" : "model.request");
      return live;
    };
    check();
    const port = this.#port(scope);
    if (input.delegate && !port.delegate) reject("isolation_unavailable");
    const delegate = input.delegate && port.delegate ? { reviewer: port.delegate.reviewer } : {};
    const accounts = port.accounts();
    if (input.kind === "selection") {
      const { path, version, diff } = await scope.read(signal);
      check();
      if (!diff) reject("scope_changed");
      return PluginModelReview.parse({
        kind: "selection",
        accounts,
        path,
        version,
        diff,
        ...delegate,
        ...(scope.transforms.length ? { transforms: scope.transforms } : {}),
        ...(scope.hooks.length ? { hooks: scope.hooks } : {}),
        ...(scope.eventHooks.length ? { eventHooks: scope.eventHooks } : {}),
        ...(scope.responseHooks.length ? { responseHooks: scope.responseHooks } : {}),
        ...(scope.usageHooks.length ? { usageHooks: scope.usageHooks } : {}),
      });
    }
    const account = accounts.find((a) => a.id === input.accountId && a.revision === input.revision);
    if (!account) reject("scope_changed");
    if (input.kind === "models") {
      const models = await port.routes(account, signal, check, "discover");
      check();
      return PluginModelReview.parse({ kind: "models", models });
    }
    const { model, from, to, instruction, version } = input;
    const callbacks = input.callbacks ? { ...input.callbacks, ...callbackIdentity(scope, input.callbacks) } : undefined;
    if (!port.safe(instruction, account)) reject("permission_denied");
    const source = await scope.read(signal);
    const lines = source.diff?.split("\n");
    if (!lines || source.version !== version || to < from || to > lines.length || to - from >= 200)
      reject("scope_changed");
    const excerpt = lines.slice(from - 1, to).join("\n");
    let content = pluginReviewContent(instruction, excerpt, !!input.delegate);
    if (!excerpt.trim() || Buffer.byteLength(content) > 8192) reject("quota_exceeded");
    if (!port.safe(excerpt, account) || !port.safe(content, account)) reject("permission_denied");
    // Neither processing path gets credentials, the route or the instruction.
    // A trusted tool needs its own explicit command before it sees any lines.
    let transform: ModelApproval["transform"];
    if (input.transform) {
      const { actionId, required, hookRunId } = input.transform;
      let hook: NonNullable<ModelApproval["transform"]>["hook"];
      let value = "";
      if (scope.hooks.includes(actionId)) {
        const { binding, principal } = scope.hookIdentity(actionId);
        const requestDigest = digestOf(
          JSON.stringify([
            scope.run.runId,
            binding,
            actionId,
            required,
            version,
            from,
            to,
            excerpt,
            instruction,
            account.id,
            account.revision,
            model,
            callbackKey(callbacks),
            input.delegate,
            input.delegate ? port.delegate?.reviewer.revision : null,
          ]),
        );
        if (!hookRunId) {
          if (!(await port.routes(account, signal, check, "verify")).includes(model)) reject("scope_changed");
          check();
          if (scope.hookIdentity(actionId).binding !== binding) reject("scope_changed");
          return PluginModelReview.parse({
            kind: "hook",
            runId: scope.run.runId,
            ...(input.delegate ? { delegate: input.delegate } : {}),
            principal,
            binding,
            actionId,
            required,
            version,
            from,
            to,
            excerpt,
            handle: newId("phook"),
            requestDigest,
            expiresAt: this.#ctx.now() + 60000,
          });
        }
        value = await scope.takeHook(hookRunId, requestDigest);
        if (scope.hookIdentity(actionId).binding !== binding) reject("scope_changed");
        hook = { runId: hookRunId, binding };
      } else if (hookRunId || !scope.transforms.includes(actionId)) reject("permission_denied");
      check();
      // The isolated child enforces one CPU second. Include launch, signature
      // verification and scheduling in the separate three-second chain budget.
      const limit = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
      try {
        if (!hook) value = await scope.transform(actionId, excerpt, limit);
      } catch (error) {
        // Authority and scope failures are never optional.
        if (error instanceof CommandError) {
          if (!["interrupted", "quota_exceeded", "incompatible_contract", "runner_timeout"].includes(error.code))
            throw error;
        } else if (!limit.aborted) throw error;
      }
      check();
      const candidate = pluginReviewContent(instruction, value, !!input.delegate);
      const valid =
        !!value.trim() &&
        !limit.aborted &&
        Buffer.byteLength(candidate) <= 8192 &&
        !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.replace(/[\n\r\t]/g, "")) &&
        port.safe(value, account) &&
        port.safe(candidate, account);
      if (!valid && required) reject("incompatible_contract");
      transform = {
        actionId,
        required,
        sourceDigest: digestOf(excerpt),
        ...(hook ? { hook } : {}),
        status: valid ? "applied" : "skipped",
        excerpt: valid ? value : excerpt,
      };
      if (valid) content = candidate;
    }
    const models = await port.routes(account, signal, check, "verify");
    if (!models.includes(model)) reject("scope_changed");
    checkCallbacks(scope, callbacks);
    if (transform?.hook && scope.hookIdentity(transform.actionId).binding !== transform.hook.binding)
      reject("scope_changed");
    const payload = {
      kind: "review" as const,
      ...delegate,
      ...(callbacks ? { callbacks } : {}),
      ...(transform ? { transform } : {}),
      account,
      model,
      from,
      to,
      version,
      content,
      calls: 1 as const,
      outputTokens: 1024 as const,
    };
    const { handle, requestDigest, expires } = this.#broker.issue(check(), this.#intent(scope.run, payload), 60000);
    if (!requestDigest) reject("permission_denied");
    return PluginModelReview.parse({ ...payload, handle, requestDigest, expiresAt: expires });
  }
  reserve(scope: Scope, approval: ModelApproval, commandId: string) {
    checkCallbacks(scope, approval.callbacks);
    if (
      approval.transform?.hook &&
      scope.hookIdentity(approval.transform.actionId).binding !== approval.transform.hook.binding
    )
      reject("scope_changed");
    const { workspaceId, runId, generation, installationId } = scope.run;
    const { principal } = scope.access().scope;
    const data: Effect = {
      capability: approval.reviewer ? "agent.delegate" : "model.request",
      status: "applying",
      requestDigest: approval.requestDigest,
      runId,
      generation,
      installationId,
      commandId,
      createdAt: this.#ctx.now(),
    };
    this.#ctx.repo.plugins.saveRecord(
      { workspace: workspaceId, kind: "effect", id: approval.handle, owner: principal, data },
      true,
    );
  }
  async send(
    scope: Scope,
    approval: ModelApproval,
    signal: AbortSignal,
    onBytes: (received: number) => void,
  ): Promise<PluginModelState> {
    const { handle, requestDigest, account, model, version, from, to } = approval;
    let dispatched = false;
    let active = true;
    const check = () => {
      signal.throwIfAborted();
      if (!active) reject("scope_changed");
      checkCallbacks(scope, approval.callbacks);
      if (
        approval.transform?.hook &&
        scope.hookIdentity(approval.transform.actionId).binding !== approval.transform.hook.binding
      )
        reject("scope_changed");
      const access = scope.access();
      checkCapability(access, approval.reviewer ? "agent.delegate" : "model.request");
      return access;
    };
    const eventId = approval.callbacks?.onEvent;
    const skippedInput = approval.transform?.status === "skipped";
    const progress =
      eventId && !skippedInput
        ? reviewProgress(
            () => this.#ctx.now(),
            signal,
            (counts, cancel) => {
              const verify = () => {
                check();
                this.#port(scope).checkAccount(account);
              };
              return scope.callback("onEvent", eventId, counts, requestDigest, verify, cancel);
            },
          )
        : undefined;
    try {
      const port = this.#port(scope);
      const models = await port.routes(account, signal, check, "verify");
      if (!models.includes(model)) reject("scope_changed");
      const verifySelection = async () => {
        const file = await scope.read(signal);
        const excerpt = file.diff
          ?.split("\n")
          .slice(from - 1, to)
          .join("\n");
        if (
          !excerpt ||
          file.version !== version ||
          !port.safe(excerpt, account) ||
          !port.safe(approval.content, account) ||
          (approval.transform &&
            (approval.transform.sourceDigest !== digestOf(excerpt) ||
              !(approval.transform.hook ? scope.hooks : scope.transforms).includes(approval.transform.actionId))) ||
          (approval.reviewer
            ? JSON.parse(approval.content).diff !== (approval.transform?.excerpt ?? excerpt)
            : !approval.content.endsWith(`\n\n${approval.transform?.excerpt ?? excerpt}`))
        )
          reject("scope_changed");
        check();
        return file;
      };
      const file = await verifySelection();
      const delegate = approval.reviewer ? port.delegate : undefined;
      if (approval.reviewer && (!delegate || JSON.stringify(approval.reviewer) !== JSON.stringify(delegate.reviewer)))
        reject("scope_changed");
      const access = check();
      this.#broker.decide(
        handle,
        requestDigest,
        { kind: "human", session: access.scope.session, authorized: true },
        true,
      );
      let usage: PluginModelUsage | undefined;
      const complete = async () => {
        if (delegate) {
          if (!(await port.routes(account, signal, check, "verify")).includes(model)) reject("scope_changed");
          await verifySelection();
        }
        check();
        if (dispatched || this.#ctx.now() >= approval.expiresAt) reject("consent_expired");
        const reply = await port.send(
          approval,
          signal,
          () => {
            this.#broker.consume(handle, check, this.#intent(scope.run, approval), () => {
              dispatched = true;
            });
          },
          (received) => {
            if (!dispatched || !active || signal.aborted) return;
            onBytes(received);
            progress?.push(received);
          },
        );
        usage = reply.usage ? PluginModelUsage.parse(reply.usage) : undefined;
        return reply.answer;
      };
      let answer = delegate ? await delegate.run({ content: approval.content, signal, complete }) : await complete();
      check();
      if (
        !dispatched ||
        !answer.trim() ||
        Buffer.byteLength(answer) > pluginReviewMaxBytes ||
        !port.safe(answer, account)
      )
        reject("permission_denied");
      const eventHook = progress ? await progress.finish() : eventId ? "skipped" : undefined;
      check();
      let responseHook: Received["responseHook"];
      const originalAnswer = answer;
      const actionId = approval.callbacks?.onResponse;
      const skipEnhancements = skippedInput || eventHook === "skipped" || eventHook === "unknown";
      if (actionId && skipEnhancements) responseHook = "skipped";
      else if (actionId) {
        // A provider reply is final before it leaves the Host. Never feed a
        // fragment, a credential or a provider object to the selected tool.
        const verify = () => {
          check();
          if (!port.safe(answer, account)) reject("permission_denied");
        };
        try {
          const value = await scope.callback("onResponse", actionId, answer, requestDigest, verify, signal);
          if (
            typeof value === "string" &&
            value.trim() &&
            Buffer.byteLength(value) <= pluginReviewMaxBytes &&
            !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.replace(/[\n\r\t]/g, "")) &&
            port.safe(value, account)
          ) {
            answer = value;
            responseHook = "applied";
          } else responseHook = "skipped";
        } catch (error) {
          responseHook = error instanceof CommandError && error.code === "outcome_unknown" ? "unknown" : "skipped";
        }
        verify();
      }
      const skipUsage = skipEnhancements || responseHook === "skipped" || responseHook === "unknown";
      return {
        status: "received",
        answer,
        ...(eventHook ? { eventHook } : {}),
        ...(responseHook ? { responseHook } : {}),
        ...(responseHook === "applied" ? { originalAnswer } : {}),
        ...(approval.callbacks?.onUsage
          ? { usageHook: !usage ? "unavailable" : skipUsage ? "dropped" : "pending" }
          : {}),
        ...(usage ? { usage } : {}),
        model,
        requestDigest,
        version,
        from,
        to,
        path: file.path,
      };
    } catch {
      return { status: dispatched ? "unknown" : "declined", requestDigest };
    } finally {
      active = false;
      progress?.close();
    }
  }
  /** Usage is best effort. Limit work across the entire Host and leave no backlog to replay. */
  async deliverUsage(
    scope: Scope,
    approval: ModelApproval,
    received: Received,
    signal: AbortSignal,
  ): Promise<NonNullable<Received["usageHook"]>> {
    const actionId = approval.callbacks?.onUsage;
    if (!actionId || !received.usage || received.usageHook !== "pending") return "unavailable";
    if (approval.requestDigest !== received.requestDigest) return "dropped";
    if (this.#usageInFlight >= 4) return "dropped";
    this.#usageInFlight++;
    try {
      const check = () => {
        signal.throwIfAborted();
        checkCallbacks(scope, approval.callbacks);
        checkCapability(scope.access(), approval.reviewer ? "agent.delegate" : "model.request");
        this.#port(scope).checkAccount(approval.account);
      };
      check();
      const { inputTokens, outputTokens } = received.usage;
      const ok = await scope.callback(
        "onUsage",
        actionId,
        { status: "completed", ...(inputTokens === undefined ? {} : { inputTokens }), outputTokens },
        received.requestDigest,
        check,
        signal,
      );
      check();
      return ok === true ? "delivered" : "dropped";
    } catch (error) {
      return error instanceof CommandError && error.code === "outcome_unknown" ? "unknown" : "dropped";
    } finally {
      this.#usageInFlight--;
    }
  }
  finish(workspace: string, approval: ModelApproval, result: PluginModelState) {
    const store = this.#ctx.repo.plugins;
    const row = store.record(workspace, "effect", approval.handle);
    const data = row?.data as Effect | undefined;
    if (!row || data?.status !== "applying" || data.requestDigest !== approval.requestDigest) return;
    const status = result.status === "received" ? "completed" : result.status === "declined" ? "declined" : "unknown";
    store.saveRecord({ ...row, data: { ...data, status } });
  }
}
