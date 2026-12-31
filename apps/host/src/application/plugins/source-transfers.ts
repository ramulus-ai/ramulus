import {
  decodePluginBundle,
  type PluginCommand,
  type PluginDirectoryQuery,
  type PluginDirectorySelection,
  type PluginGithubOrigin,
  type PluginGithubReview,
  type PluginImportTicket,
  PluginProvenance,
  PluginRegistryCopy,
  type PluginRegistryMode,
  type PluginRegistryPage,
  type PluginRegistrySelection,
  PluginSourceBaseline,
  type PluginSourceBundle,
  type PluginSourceComparison,
  type PluginSourceOrigin,
  parsePluginGithubLink,
  pluginBundleBytes,
  pluginRepository,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import { digestOf, sourceDigest } from "./build.ts";
import { canUsePluginDirectory, type PluginActor, type PluginContext, reject } from "./context.ts";

export type ReadPluginGithub = (
  link: string,
  signal: AbortSignal,
) => Promise<
  | Exclude<PluginGithubReview, { status: "ready" }>
  | { status: "ready"; origin: PluginGithubOrigin; bundle: PluginSourceBundle }
>;
export type SourceLineage = { origin?: PluginSourceOrigin; provenance: PluginProvenance; registryRevision?: number };
interface Pending {
  selection?: PluginRegistrySelection;
  lineage?: SourceLineage;
  actor: string;
  session: string;
  workspace: string;
  issued: number;
  attempt?: { commandId: string; authorityId: string; digest: string };
  ticket: PluginImportTicket;
  data: PluginSourceBundle;
  lifetime: AbortController;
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
    if (!directory || !canUsePluginDirectory(actor)) reject("permission_denied");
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
    const { name, id, sourceDigest } = origin;
    const provenance = { kind: "directory" as const, name, id, sourceDigest };
    return { origin, bundle, ticket: this.prepare(actor, workspace, JSON.stringify(bundle), { origin, provenance }) };
  }
  #registryPage(actor: PluginActor, workspace: string, mode: PluginRegistryMode, page: PluginRegistryPage) {
    // Take a conservative cursor before reading the operator's heads. The
    // adapter may share this index and refresh promise across several callers.
    const seq = this.#ctx.changesFor(actor, workspace, -1).seq;
    const copies: PluginRegistryCopy[] = [];
    const { registry } = page;
    if (registry.repositoryId && registry.ownerId && registry.commit) {
      // A missing entry in the packaged subset or a suppressed damaged cache
      // says nothing about withdrawal. Compare only with a newer checked index.
      const listed =
        mode !== "bundled" && page.status !== "bundled" && page.checkedAt > 0
          ? new Set(registry.entries.map(({ id }) => id))
          : undefined;
      for (const row of this.#ctx.repo.plugins.registryDrafts(actor.id)) {
        const { draftId, title, revision, sourceDigest, registryRevision } = row;
        if (!this.#ctx.mayReadDraft(actor, workspace, draftId, row.scope)) continue;
        const from = PluginSourceBaseline.safeParse(row.sourceOrigin).data;
        if (
          from?.kind !== "registry" ||
          from.repository !== pluginRepository ||
          from.repositoryId !== registry.repositoryId ||
          from.ownerId !== registry.ownerId ||
          from.revision > revision ||
          (from.revision === revision && from.sourceDigest !== sourceDigest)
        )
          continue;
        const removed =
          listed &&
          registryRevision !== null &&
          Number.isSafeInteger(registryRevision) &&
          registryRevision > 0 &&
          registry.revision > registryRevision &&
          !listed.has(from.path);
        const copy = PluginRegistryCopy.safeParse({
          entryId: from.path,
          draftId,
          title,
          revision,
          sourceDigest,
          baselineDigest: from.sourceDigest,
          commit: from.commit,
          ...(removed ? { removed: true } : {}),
        });
        if (copy.success) copies.push(copy.data);
      }
    }
    return { ...page, local: { seq, copies } };
  }
  async registry(
    actor: PluginActor,
    workspace: string,
    query: PluginRegistryMode | PluginRegistrySelection,
    signal: AbortSignal,
  ) {
    const registry = this.#ctx.options.registry;
    if (!registry) reject("unsupported_channel");
    if (typeof query === "string")
      return this.#source(actor, workspace, signal, async (active) => {
        if (query === "contribution" && !registry.contributions) reject("unsupported_channel");
        const page = await registry.list(query, active);
        active.throwIfAborted();
        if (query === "contribution") return page;
        return this.#registryPage(actor, workspace, query, page);
      });
    const outcome = await this.#source(actor, workspace, signal, (active, scope) =>
      registry.load(query, scope, active),
    );
    const { origin, bundle, entry } = outcome;
    if (
      entry.id !== query.id ||
      entry.bundleDigest !== query.bundleDigest ||
      entry.sourceDigest !== bundle.sourceDigest ||
      !!origin !== query.revision > 0 ||
      (origin &&
        (origin.kind !== "registry" ||
          origin.repository !== pluginRepository ||
          origin.path !== query.id ||
          origin.sourceDigest !== bundle.sourceDigest))
    )
      reject("digest_mismatch");
    // Bind the credit from the same verified snapshot as the reviewed bytes.
    // An offline revision-zero snapshot has no upstream commit to follow.
    const provenance: PluginProvenance = {
      kind: "registry",
      repository: pluginRepository,
      path: entry.path,
      ...(origin ? { commit: origin.commit } : {}),
      attribution: entry.attribution,
      license: entry.license,
      sourceDigest: entry.sourceDigest,
    };
    const upstream = origin ? { origin } : {};
    const lineage = origin ? { origin, provenance, registryRevision: query.revision } : { provenance };
    const ticket = this.prepare(actor, workspace, JSON.stringify(bundle), lineage, query);
    return { bundle, ...upstream, ticket };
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
    const { repository, path, commit, sourceDigest } = origin;
    const provenance = { kind: "author" as const, repository, path, commit, sourceDigest };
    const ticket = this.prepare(actor, workspace, JSON.stringify(bundle), { origin, provenance });
    return { status: "ready", ticket, origin, bundle };
  }
  prepare(
    actor: PluginActor,
    workspace: string,
    raw: string,
    lineage?: SourceLineage,
    selection?: PluginRegistrySelection,
  ) {
    if (this.#ctx.safety(workspace).enabled) reject("permission_denied");
    let data: PluginSourceBundle;
    try {
      data = decodePluginBundle(raw);
    } catch {
      reject("incompatible_contract");
    }
    this.verify(data);
    const issued = this.#ctx.now();
    this.#prune(issued);
    if (this.#pending.size >= 4) reject("quota_exceeded");
    const ticket: PluginImportTicket = {
      ...(lineage?.origin && this.#ctx.options.scripts ? { compareAccess: true as const } : {}),
      handle: newId("ps"),
      sourceDigest: data.sourceDigest,
      title: data.title,
      files: data.files.length,
      expiresAt: issued + 60000,
    };
    const timer = setTimeout(() => this.#drop(ticket.handle), 60000);
    timer.unref();
    const pending: Pending = {
      ...(selection ? { selection: { ...selection } } : {}),
      ...(lineage ? { lineage: { ...lineage, provenance: PluginProvenance.parse(lineage.provenance) } } : {}),
      actor: actor.id,
      session: actor.session,
      workspace,
      issued,
      lifetime: new AbortController(),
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
  #expired(pending: Pending, now: number) {
    if (
      pending.issued > now ||
      pending.ticket.expiresAt <= now ||
      (pending.selection && !this.#ctx.options.registry?.listed(pending.selection))
    )
      return true;

    // A rejected import rolls back its write, then records a separate receipt.
    // Spend only a settled attempt. A storage rollback without a receipt must
    // leave the ticket available, even if a different caller reuses the ID.
    const attempt = pending.attempt;
    if (!attempt) return false;
    const binding = this.#ctx.repo.receiptBinding(attempt.commandId);
    return (
      binding?.authorityId === attempt.authorityId &&
      binding.digest === attempt.digest &&
      !!this.#ctx.repo.receipt(attempt.commandId)
    );
  }
  #prune(now: number) {
    for (const [key, pending] of this.#pending) if (this.#expired(pending, now)) this.#drop(key);
  }
  #owned(
    actor: PluginActor,
    workspace: string,
    { handle, sourceDigest }: Pick<PluginImportTicket, "handle" | "sourceDigest">,
  ) {
    const pending = this.#pending.get(handle);
    if (
      pending?.actor === actor.id &&
      pending.session === actor.session &&
      pending.workspace === workspace &&
      pending.ticket.sourceDigest === sourceDigest
    )
      return pending;
  }
  release(actor: PluginActor, workspace: string, ticket: Pick<PluginImportTicket, "handle" | "sourceDigest">) {
    // Dismissal only releases a preview. A rolled-back command can still need its ticket to recover.
    const pending = this.#owned(actor, workspace, ticket);
    if (pending && !pending.attempt) this.#drop(ticket.handle);
  }
  inspect(actor: PluginActor, workspaceId: string, reference: PluginSourceComparison) {
    const pending = this.#resolve(actor, { ...reference, workspaceId });
    if (pending.attempt || !pending.ticket.compareAccess || !pending.lineage?.origin) reject("consent_expired");
    return { bundle: pending.data, origin: pending.lineage.origin, signal: pending.lifetime.signal };
  }
  #resolve(actor: PluginActor, cmd: Pick<PluginImportTicket, "handle" | "sourceDigest"> & { workspaceId: string }) {
    const pending = this.#owned(actor, cmd.workspaceId, cmd);
    if (!pending || this.#ctx.safety(cmd.workspaceId).enabled) reject("consent_expired");
    if (this.#expired(pending, this.#ctx.now())) {
      this.#drop(cmd.handle);
      reject("consent_expired");
    }
    return pending;
  }
  async recheck(actor: PluginActor, cmd: Extract<PluginCommand, { type: "plugin.draft.import" }>) {
    const pending = this.#resolve(actor, cmd);
    const origin = pending.lineage?.origin;
    if (origin?.kind !== "directory") return;
    // A changed directory can fail before the write transaction is opened.
    // A competing check that hit the read limit must not revoke the first one.
    try {
      const latest = await this.#readDirectory(actor, cmd.workspaceId, origin, AbortSignal.timeout(5000));
      if (
        this.#resolve(actor, cmd) !== pending ||
        latest.sourceDigest !== origin.sourceDigest ||
        this.verify(latest).title !== pending.data.title
      )
        reject("draft_conflict");
      return origin;
    } catch (error) {
      if (
        error instanceof CommandError &&
        ["draft_conflict", "source_ref_invalid", "digest_mismatch"].includes(error.code) &&
        this.#pending.get(cmd.handle) === pending
      )
        this.#drop(cmd.handle);
      throw error;
    }
  }
  take(actor: PluginActor, cmd: Extract<PluginCommand, { type: "plugin.draft.import" }>, checked?: PluginSourceOrigin) {
    const pending = this.#resolve(actor, cmd);
    const origin = pending.lineage?.origin;
    if (origin?.kind === "directory" && (!this.#directory(actor) || origin !== checked)) reject("consent_expired");
    const binding = this.#ctx.repo.receiptBinding(cmd.commandId);
    if (binding) pending.attempt = { commandId: cmd.commandId, ...binding };
    this.#ctx.repo.afterCommit(() => this.#drop(cmd.handle));
    return { data: this.verify(pending.data), lineage: pending.lineage };
  }
  get pending() {
    this.#prune(this.#ctx.now());
    return this.#pending.size;
  }
  #drop(key: string) {
    const entry = this.#pending.get(key);
    this.#pending.delete(key);
    clearTimeout(entry?.timer);
    entry?.lifetime.abort();
    entry?.unwatch?.();
  }
  clear(workspace?: string) {
    this.#ctx.options.registry?.clear();
    for (const [key, controller] of this.#reading)
      if (!workspace || JSON.parse(key)[0] === workspace) controller.abort();
    for (const [key, p] of this.#pending) if (!workspace || p.workspace === workspace) this.#drop(key);
  }
}
