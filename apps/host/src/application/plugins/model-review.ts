import {
  type PluginModelAccount,
  type PluginModelInput,
  PluginModelReview,
  type PluginModelState,
  type PluginModelUsage,
  type PluginReviewer,
  type PluginRun,
  pluginReviewContent,
  pluginReviewMaxBytes,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import { checkCapability, type PluginAccess, type PluginBroker } from "./access.ts";
import { digestOf } from "./build.ts";
import { type PluginContext, reject } from "./context.ts";
import type { SelectedFile } from "./scripts.ts";

export type ModelApproval = Extract<PluginModelReview, { kind: "review" }>;
export interface ModelConnector {
  delegate?: {
    reviewer: PluginReviewer;
    run(turn: { content: string; signal: AbortSignal; complete: () => Promise<string> }): Promise<string>;
  };
  accounts(): PluginModelAccount[];
  routes(account: PluginModelAccount, signal: AbortSignal, check: () => void): Promise<string[]>;
  safe(text: string): boolean;
  send(
    request: ModelApproval,
    signal: AbortSignal,
    beforeSend: () => void,
    onBytes: (received: number) => void,
  ): Promise<{ answer: string; usage?: PluginModelUsage }>;
}
type Scope = {
  run: PluginRun;
  access: () => PluginAccess;
  read: (signal: AbortSignal) => Promise<SelectedFile>;
  transforms: string[];
  transform: (actionId: string, input: string, signal: AbortSignal) => Promise<string>;
};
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
  constructor(ctx: PluginContext, broker: PluginBroker) {
    this.#ctx = ctx;
    this.#broker = broker;
  }
  #port() {
    const connector = this.#ctx.options.models;
    if (!connector) reject("isolation_unavailable");
    return connector;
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
          reviewer && [reviewer.runtime, reviewer.version, reviewer.revision, reviewer.role],
          transform && [
            transform.actionId,
            transform.required,
            transform.status,
            transform.sourceDigest,
            transform.excerpt,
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
    const port = this.#port();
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
      });
    }
    const account = accounts.find((a) => a.id === input.accountId && a.revision === input.revision);
    if (!account) reject("scope_changed");
    if (input.kind === "models") {
      const models = await port.routes(account, signal, check);
      check();
      return PluginModelReview.parse({ kind: "models", models });
    }
    const { model, from, to, instruction, version } = input;
    if (!port.safe(instruction)) reject("permission_denied");
    const source = await scope.read(signal);
    const lines = source.diff?.split("\n");
    if (!lines || source.version !== version || to < from || to > lines.length || to - from >= 200)
      reject("scope_changed");
    const excerpt = lines.slice(from - 1, to).join("\n");
    let content = pluginReviewContent(instruction, excerpt, !!input.delegate);
    if (!excerpt.trim() || Buffer.byteLength(content) > 8192) reject("quota_exceeded");
    if (!port.safe(excerpt) || !port.safe(content)) reject("permission_denied");
    // Only the selected lines enter a fresh, zero-capability action. Credentials,
    // routing, review instructions and the system message never enter the guest.
    let transform: ModelApproval["transform"];
    if (input.transform) {
      const { actionId, required } = input.transform;
      if (!scope.transforms.includes(actionId)) reject("permission_denied");
      check();
      // The isolated child enforces one CPU second. Include launch, signature
      // verification and scheduling in the separate three-second chain budget.
      const limit = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
      let value = "";
      try {
        value = await scope.transform(actionId, excerpt, limit);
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
        port.safe(value) &&
        port.safe(candidate);
      if (!valid && required) reject("incompatible_contract");
      transform = {
        actionId,
        required,
        sourceDigest: digestOf(excerpt),
        status: valid ? "applied" : "skipped",
        excerpt: valid ? value : excerpt,
      };
      if (valid) content = candidate;
    }
    const models = await port.routes(account, signal, check);
    if (!models.includes(model)) reject("scope_changed");
    const payload = {
      kind: "review" as const,
      ...delegate,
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
      const access = scope.access();
      checkCapability(access, approval.reviewer ? "agent.delegate" : "model.request");
      return access;
    };
    try {
      const port = this.#port();
      const models = await port.routes(account, signal, check);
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
          !port.safe(excerpt) ||
          (approval.transform &&
            (approval.transform.sourceDigest !== digestOf(excerpt) ||
              !scope.transforms.includes(approval.transform.actionId))) ||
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
          if (!(await port.routes(account, signal, check)).includes(model)) reject("scope_changed");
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
          onBytes,
        );
        usage = reply.usage;
        return reply.answer;
      };
      const answer = delegate ? await delegate.run({ content: approval.content, signal, complete }) : await complete();
      check();
      if (!dispatched || !answer.trim() || Buffer.byteLength(answer) > pluginReviewMaxBytes || !port.safe(answer))
        reject("permission_denied");
      return {
        status: "received",
        answer,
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
