import {
  decodePluginBundle,
  type PluginCommand,
  type PluginDirectoryQuery,
  type PluginDirectorySelection,
  type PluginGithubOrigin,
  type PluginGithubReview,
  type PluginImportTicket,
  type PluginRegistryMode,
  type PluginRegistrySelection,
  type PluginSourceBundle,
  type PluginSourceOrigin,
  parsePluginGithubLink,
  pluginBundleBytes,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { digestOf, sourceDigest } from "./build.ts";
import { type PluginActor, type PluginContext, pluginDevice, reject } from "./context.ts";

export type ReadPluginGithub = (
  link: string,
  signal: AbortSignal,
) => Promise<
  | Exclude<PluginGithubReview, { status: "ready" }>
  | { status: "ready"; origin: PluginGithubOrigin; bundle: PluginSourceBundle }
>;
interface Pending {
  origin?: PluginSourceOrigin;
  actor: string;
  session: string;
  workspace: string;
  issued: number;
  ticket: PluginImportTicket;
  data: PluginSourceBundle;
  timer: ReturnType<typeof setTimeout>;
  unwatch?: () => void;
}

/** Import is an operator decision about an exact file set, never an install.
 * Staging is bounded, volatile and independent of the durable command journal. */
export class SourceTransfers {
  readonly #ctx: PluginContext;
  readonly #pending = new Map<string, Pending>();
  constructor(ctx: PluginContext) {
    this.#ctx = ctx;
  }

  verify(data: PluginSourceBundle) {
    const verify = this.#ctx.options.verifySource;
    if (!verify) reject("unsupported_channel");
    if (sourceDigest(data.files) !== data.sourceDigest || data.files.some((f) => digestOf(f.source) !== f.blobId))
      reject("digest_mismatch");
    if (Buffer.byteLength(JSON.stringify(data)) > pluginBundleBytes) reject("quota_exceeded");
    verify(data);
    return data;
  }

  readonly #reading = new Map<string, AbortController>();
  async #source<T>(
    actor: PluginActor,
    workspace: string,
    signal: AbortSignal,
    read: (signal: AbortSignal, scope: string) => Promise<T>,
  ) {
    if (actor.kind !== "operator" || actor.readOnly || this.#ctx.safety(workspace).enabled) reject("permission_denied");
    const key = JSON.stringify([workspace, actor.id, actor.session]);
    if (this.#reading.has(key) || this.#reading.size >= 4) reject("quota_exceeded");
    const controller = new AbortController();
    const watch = this.#ctx.watchSource(actor, workspace, () => controller.abort());
    this.#reading.set(key, controller);
    const active = AbortSignal.any([signal, controller.signal]);
    try {
      active.throwIfAborted();
      const result = await read(active, key).catch(() => reject("source_ref_invalid"));
      active.throwIfAborted();
      if (
        !watch.active() ||
        this.#ctx.safety(workspace).enabled ||
        this.#ctx.actor(actor.id, workspace, "approve").session !== actor.session
      )
        reject("scope_changed");
      return result;
    } finally {
      watch.close();
      this.#reading.delete(key);
    }
  }
  #directory(actor: PluginActor) {
    const directory = this.#ctx.options.directory;
    if (
      !directory ||
      actor.id !== "local-operator" ||
      actor.kind !== "operator" ||
      actor.readOnly ||
      actor.browserSession ||
      actor.delegation ||
      pluginDevice(actor)
    )
      reject("permission_denied");
    return directory;
  }
  async #readDirectory(actor: PluginActor, workspace: string, ref: PluginDirectorySelection, signal: AbortSignal) {
    const directory = this.#directory(actor);
    if (ref.sourceId !== directory.sourceId) reject("scope_changed");
    return this.#source(actor, workspace, AbortSignal.any([signal, AbortSignal.timeout(5000)]), (active) =>
      directory.read(ref, active),
    );
  }
  async directory(actor: PluginActor, workspace: string, query: PluginDirectoryQuery, signal: AbortSignal) {
    const directory = this.#directory(actor);
    if ("list" in query)
      return this.#source(actor, workspace, AbortSignal.any([signal, AbortSignal.timeout(5000)]), (active) =>
        directory.list(query.after, active),
      );
    const bundle = await this.#readDirectory(actor, workspace, query, signal);
    const origin = {
      kind: "directory" as const,
      sourceId: directory.sourceId,
      name: directory.name,
      id: query.id,
      sourceDigest: bundle.sourceDigest,
    };
    return { origin, bundle, ticket: this.prepare(actor, workspace, JSON.stringify(bundle), origin) };
  }
  async registry(
    actor: PluginActor,
    workspace: string,
    query: PluginRegistryMode | PluginRegistrySelection,
    signal: AbortSignal,
  ) {
    const registry = this.#ctx.options.registry;
    if (!registry) reject("unsupported_channel");
    if (typeof query === "string") return this.#source(actor, workspace, signal, () => registry.list(query));
    const outcome = await this.#source(actor, workspace, signal, (active, scope) =>
      registry.load(query, scope, active),
    );
    const { origin, bundle } = outcome;
    if (
      origin &&
      (origin.kind !== "registry" || origin.path !== query.id || origin.sourceDigest !== bundle.sourceDigest)
    )
      reject("digest_mismatch");
    return { ...outcome, ticket: this.prepare(actor, workspace, JSON.stringify(bundle), origin) };
  }
  async github(actor: PluginActor, workspace: string, raw: string, signal: AbortSignal): Promise<PluginGithubReview> {
    const read = this.#ctx.options.readGithub;
    const target = parsePluginGithubLink(raw);
    if (!read || !target || actor.kind !== "operator" || actor.readOnly || this.#ctx.safety(workspace).enabled)
      reject("permission_denied");
    const outcome = await this.#source(actor, workspace, signal, (active) => read(raw, active));
    if (outcome.status !== "ready") return outcome;
    const { bundle, origin } = outcome;
    if (
      origin.kind !== "author" ||
      origin.repository !== target.repository ||
      origin.path !== target.parts.join("/") ||
      origin.commit !== target.commit ||
      origin.sourceDigest !== bundle.sourceDigest
    )
      reject("digest_mismatch");
    const ticket = this.prepare(actor, workspace, JSON.stringify(bundle), origin);
    return { status: "ready", ticket, origin, bundle };
  }
  prepare(actor: PluginActor, workspace: string, raw: string, origin?: PluginSourceOrigin) {
    if (this.#ctx.safety(workspace).enabled) reject("permission_denied");
    let data: PluginSourceBundle;
    try {
      data = decodePluginBundle(raw);
    } catch {
      reject("incompatible_contract");
    }
    this.verify(data);
    const issued = this.#ctx.now();
    for (const [key, p] of this.#pending) if (p.issued > issued || p.ticket.expiresAt <= issued) this.#drop(key);
    if (this.#pending.size >= 4) reject("quota_exceeded");
    const ticket: PluginImportTicket = {
      handle: newId("ps"),
      sourceDigest: data.sourceDigest,
      title: data.title,
      files: data.files.length,
      expiresAt: issued + 60000,
    };
    const timer = setTimeout(() => this.#drop(ticket.handle), 60000);
    timer.unref();
    const pending: Pending = {
      ...(origin ? { origin } : {}),
      actor: actor.id,
      session: actor.session,
      workspace,
      issued,
      ticket,
      data,
      timer,
    };
    this.#pending.set(ticket.handle, pending);
    if (actor.browserSession) {
      const watch = this.#ctx.watchSource(actor, workspace, () => this.#drop(ticket.handle));
      if (!this.#pending.has(ticket.handle)) {
        watch.close();
        reject("scope_changed");
      }
      pending.unwatch = watch.close;
    }
    return ticket;
  }
  #resolve(actor: PluginActor, cmd: Extract<PluginCommand, { type: "plugin.draft.import" }>) {
    const pending = this.#pending.get(cmd.handle);
    const now = this.#ctx.now();
    if (
      !pending ||
      pending.actor !== actor.id ||
      pending.session !== actor.session ||
      pending.workspace !== cmd.workspaceId ||
      pending.issued > now ||
      pending.ticket.expiresAt <= now ||
      pending.ticket.sourceDigest !== cmd.sourceDigest ||
      this.#ctx.safety(cmd.workspaceId).enabled
    )
      reject("consent_expired");
    return pending;
  }
  async recheck(actor: PluginActor, cmd: Extract<PluginCommand, { type: "plugin.draft.import" }>) {
    const pending = this.#resolve(actor, cmd);
    const { origin } = pending;
    if (origin?.kind !== "directory") return;
    const latest = await this.#readDirectory(actor, cmd.workspaceId, origin, AbortSignal.timeout(5000));
    if (
      this.#resolve(actor, cmd) !== pending ||
      latest.sourceDigest !== origin.sourceDigest ||
      this.verify(latest).title !== pending.data.title
    )
      reject("draft_conflict");
    return origin;
  }
  take(actor: PluginActor, cmd: Extract<PluginCommand, { type: "plugin.draft.import" }>, checked?: PluginSourceOrigin) {
    const pending = this.#resolve(actor, cmd);
    if (pending.origin?.kind === "directory" && (!this.#directory(actor) || pending.origin !== checked))
      reject("consent_expired");
    this.#ctx.repo.afterCommit(() => this.#drop(cmd.handle));
    return { data: this.verify(pending.data), origin: pending.origin };
  }
  get pending() {
    return this.#pending.size;
  }
  #drop(key: string) {
    const entry = this.#pending.get(key);
    this.#pending.delete(key);
    clearTimeout(entry?.timer);
    entry?.unwatch?.();
  }
  clear(workspace?: string) {
    this.#ctx.options.registry?.clear();
    for (const [key, controller] of this.#reading)
      if (!workspace || JSON.parse(key)[0] === workspace) controller.abort();
    for (const [key, p] of this.#pending) if (!workspace || p.workspace === workspace) this.#drop(key);
  }
}
