import type { PluginCommand, PluginDraft, PluginDraftProgress, PluginProposal } from "@ramulus/core";
import {
  isPluginTextAction,
  PluginSourceBundle,
  type PluginSourceOrigin,
  type PluginTextTrial,
  pluginSourceChanges,
  pluginSourceLimits,
  samePluginSource,
  validPluginPaths,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import { digestOf, sourceDigest } from "./build.ts";
import { recordBuildPhase } from "./build-history.ts";
import { type PluginCatalogService, type PluginPackage, pluginAction } from "./catalog.ts";
import { type PluginActor, type PluginContext, pluginSessionPolicy, reject } from "./context.ts";
import {
  checkRetainedData,
  hasPrivateState,
  inspectPrivateState,
  retainedData,
  stateCompatible,
  upgradeState,
} from "./private-state.ts";
import { diagnosticRef } from "./recent.ts";
import type { PluginRuns } from "./runs.ts";
import {
  actionPermissions,
  loadProgram,
  type PluginProgram,
  primaryAction,
  programDigest,
  programSource,
  sampleInput,
  scriptPermissions,
  selectionActions,
  storeProgram,
} from "./scripts.ts";
import { SourceTransfers } from "./source-transfers.ts";
import { acceptTrustedUpdate, checkSystemTrust, updateReview } from "./system-trust.ts";
import type { ServiceLease, TrustedSwap, TrustedVersion } from "./trusted-runtime.ts";

type DraftCommand<T extends PluginCommand["type"]> = Extract<PluginCommand, { type: T }>;
type Compiled = Extract<PluginProgram, { script: unknown }> & {
  buildRef?: string;
  ok: true;
  digest: string;
  lockDigest: string;
};
// Internal only. A pending repair must survive a restart or cancellation
// without becoming permission to create a different build at the same revision.
type StoredDraft = PluginDraft & { repairBuild?: string; transferred?: true; draftSession?: string };
const key = (id: string, revision: number) => `${id}.${revision}`;
const bound = (id: string, blobId: string) => `${id}.${blobId}`;

export function withDraftProgress(
  draft: PluginDraft,
  previous?: PluginDraft,
  detail?: PluginDraftProgress["detail"],
): PluginDraft {
  const phase: PluginDraftProgress["phase"] | undefined =
    draft.status === "checking" || draft.status === "building" || draft.status === "sampling"
      ? draft.status
      : undefined;
  if (!phase) {
    if (!draft.progress) return draft;
    const { progress: _progress, ...rest } = draft;
    return rest;
  }
  const completed = phase === "checking" ? 1 : phase === "building" ? 2 : 3;
  const prior = previous?.progress;
  const incoming = draft.progress;
  const priorOrdinal = Math.max(prior?.ordinal ?? 0, incoming?.ordinal ?? 0);
  const ordinal = prior && prior.phase !== phase ? priorOrdinal + 1 : Math.max(1, priorOrdinal);
  const progress: PluginDraftProgress = {
    phase,
    ...(detail || incoming?.detail || (prior?.phase === phase ? prior.detail : undefined)
      ? { detail: detail ?? incoming?.detail ?? (prior?.phase === phase ? prior.detail : undefined) }
      : {}),
    completed,
    total: 3,
    ordinal,
  };
  return { ...draft, progress };
}

function previewPackage(draft: PluginDraft, revision: number, result: Compiled): PluginPackage {
  return {
    installation: {
      installationId: draft.draftId,
      workspaceId: draft.workspaceId,
      generation: revision,
      title: draft.title,
      origin: "private",
      digest: result.digest,
      status: "active",
      ...selectionActions(result),
      actions: result.script.actions.map((a) => a.id),
      entry: "script",
      ...(result.script.view ? { view: "open" as const } : {}),
    },
    script: result.script,
    ...(result.buildRef ? { buildRef: result.buildRef } : {}),
    draftRevision: revision,
    subjects: [],
  };
}

function textPreview(pkg: PluginPackage) {
  const action = pkg.script?.actions[0];
  if (!action || !isPluginTextAction(action) || action.input.kind !== "string" || pkg.script?.view) return {};
  return { textPreview: { maxBytes: action.input.maxBytes ?? 16384 } };
}
const inProgress = (draft: PluginDraft) => ["queued", "checking", "building", "sampling"].includes(draft.status);

export class PluginDrafts {
  readonly #ctx: PluginContext;
  readonly #runs: PluginRuns;
  readonly #transfers: SourceTransfers;
  readonly #catalog: PluginCatalogService;
  readonly #building = new Map<string, AbortController>();
  readonly #queue = new Map<string, () => void>();
  #closed = false;

  constructor(ctx: PluginContext, runs: PluginRuns, catalog: PluginCatalogService) {
    this.#ctx = ctx;
    this.#runs = runs;
    this.#transfers = new SourceTransfers(ctx);
    this.#catalog = catalog;
  }

  #get(actor: PluginActor, workspace: string, id: string) {
    const record = this.#ctx.repo.plugins.record(workspace, "draft", id);
    if (!record || !this.#ctx.mayInspect(actor, record.owner) || !this.#ctx.mayReadDraft(actor, workspace, id))
      reject("not_found");
    return { draft: record.data as StoredDraft, owner: record.owner };
  }
  /** A ready checkpoint may have lost its derived bytes in a partial restore.
   * Check only the requested draft. Never build or start a guest on a read. */
  project(draft: StoredDraft, owner: string): PluginDraft {
    const { repairBuild: _repair, transferred, draftSession, ...visible } = this.#inspect(draft, owner);
    const source = this.#ctx.options.resolve(owner, draft.workspaceId);
    if (
      visible.status === "ready" &&
      !transferred &&
      visible.textPreview &&
      visible.scriptActions?.length === 1 &&
      source &&
      !source.upstream &&
      (source.kind === "operator" || digestOf(source.session) === draftSession) &&
      !this.#ctx.repo.plugins.record(draft.workspaceId, "installation", draft.draftId)
    )
      return { ...visible, quickKeep: true as const };
    return visible;
  }
  #inspect(draft: StoredDraft, owner: string): StoredDraft {
    const { workspaceId, draftId, revision } = draft;
    if (draft.status !== "ready" || !draft.scriptActions || draft.previewRevision !== revision) return draft;
    const store = this.#ctx.repo.plugins;
    const row = store.record(workspaceId, "build", key(draftId, revision));
    const built = row?.data as Compiled | undefined;
    const matches =
      built?.ok &&
      built.script &&
      built.lockDigest === draft.lockDigest &&
      row?.owner === owner &&
      built.digest === draft.previewDigest &&
      programDigest(built) === built.digest;
    if (matches && built?.script) {
      try {
        loadProgram(store, workspaceId, draftId, built.script);
        return draft;
      } catch (error) {
        if (!(error instanceof CommandError && error.code === "digest_mismatch")) throw error;
      }
    }
    const {
      runId: _run,
      previewRevision: _revision,
      previewDigest: _digest,
      textPreview: _text,
      previewAction: _action,
      previewSource: _source,
      scriptActions: _script,
      selectionActions: _selection,
      actionPermissions: _permissions,
      ...head
    } = draft;
    return {
      ...head,
      status: "interrupted",
      ...(matches ? { repairBuild: digestOf(JSON.stringify(built)) } : {}),
      diagnostic: { code: "digest_mismatch", retry: matches ? "refresh" : "edit" },
    };
  }
  /** Record a broken current sample alongside recovery of its installation.
   * Keep the completed build history intact. A retry gets its own attempt. */
  checkArtifact(workspace: string, id: string) {
    const store = this.#ctx.repo.plugins;
    const row = store.record(workspace, "draft", id);
    if (!row) return;
    const draft = row.data as PluginDraft;
    if (draft.draftId !== id || draft.workspaceId !== workspace) return;
    const next = this.#inspect(draft, row.owner);
    if (draft === next) return;
    store.saveRecord({ ...row, data: next });
    this.#ctx.notify(row.owner, {
      type: "plugin.draft.changed",
      workspaceId: workspace,
      resourceId: id,
      revision: next.revision,
      status: next.status,
    });
  }

  read(actor: PluginActor, workspace: string, id: string) {
    const { draft, owner } = this.#get(actor, workspace, id);
    return this.project(draft, owner);
  }
  list(actor: PluginActor, workspace: string) {
    const items = this.#ctx.repo.plugins
      .draftSummaries(workspace, actor.id)
      .filter((row) => this.#ctx.mayReadDraft(actor, workspace, row.draftId));
    return { items, seq: this.#ctx.changes(actor.id, workspace, -1).seq };
  }
  #revisionSnapshot(actor: PluginActor, workspace: string, id: string, revision: number) {
    const { owner, draft } = this.#get(actor, workspace, id);
    if (!Number.isSafeInteger(revision) || revision < 1 || revision > draft.revision) reject("not_found");
    const row = this.#ctx.repo.plugins.record(workspace, "revision", key(id, revision));
    if (!row || row.owner !== owner) reject("not_found");
    const snapshot = row.data as PluginDraft;
    if (
      snapshot.workspaceId !== workspace ||
      snapshot.draftId !== id ||
      snapshot.revision !== revision ||
      !validPluginPaths(snapshot.files.map((file) => file.path)) ||
      sourceDigest(snapshot.files) !== snapshot.sourceDigest
    )
      reject("digest_mismatch");
    return { owner, files: snapshot.files };
  }
  revision(actor: PluginActor, workspace: string, id: string, revision: number, path?: string) {
    const { owner, files } = this.#revisionSnapshot(actor, workspace, id, revision);
    if (path === undefined) return { revision, files };
    const file = files.find((f) => f.path === path);
    if (!file) reject("not_found");
    const blob = this.#ctx.repo.plugins.record(workspace, "source", bound(id, file.blobId));
    if (!blob || blob.owner !== owner || typeof blob.data !== "string" || digestOf(blob.data) !== file.blobId)
      reject("digest_mismatch");
    return { revision, files, source: blob.data };
  }

  exportSource(actor: PluginActor, workspace: string, id: string, revision: number) {
    const { owner, draft } = this.#get(actor, workspace, id);
    const { files } = this.revision(actor, workspace, id, revision);
    let bytes = 0;
    const entries = files.map(({ path, blobId }) => {
      const row = this.#ctx.repo.plugins.record(workspace, "source", bound(id, blobId));
      if (row?.owner !== owner || typeof row.data !== "string") reject("digest_mismatch");
      bytes += Buffer.byteLength(row.data);
      if (bytes > pluginSourceLimits.bytes) reject("quota_exceeded");
      return { path, blobId, source: row.data };
    });
    const data = PluginSourceBundle.safeParse({
      format: "ramulus.plugin.source.v1",
      title: draft.title,
      sourceDigest: sourceDigest(files),
      files: entries,
    });
    if (!data.success) reject("incompatible_contract");
    return this.#transfers.verify(data.data);
  }
  directory(
    actor: PluginActor,
    workspace: string,
    query: Parameters<SourceTransfers["directory"]>[2],
    signal: AbortSignal,
  ) {
    return this.#transfers.directory(actor, workspace, query, signal);
  }
  async stageImport(actor: PluginActor, cmd: DraftCommand<"plugin.draft.import">) {
    const proof = await this.#transfers.recheck(actor, cmd);
    if (!proof) return;
    return () => this.importSource(this.#ctx.authorize(actor.id, cmd), cmd, proof);
  }
  registry(
    actor: PluginActor,
    workspace: string,
    query: Parameters<SourceTransfers["registry"]>[2],
    signal: AbortSignal,
  ) {
    return this.#transfers.registry(actor, workspace, query, signal);
  }
  prepareGithub(actor: PluginActor, workspace: string, link: string, signal: AbortSignal) {
    return this.#transfers.github(actor, workspace, link, signal);
  }
  prepareSource(actor: PluginActor, workspace: string, raw: string) {
    return this.#transfers.prepare(actor, workspace, raw);
  }
  importSource(actor: PluginActor, cmd: DraftCommand<"plugin.draft.import">, checked?: PluginSourceOrigin) {
    const { data, origin } = this.#transfers.take(actor, cmd, checked);
    return this.importVerified(actor, cmd, data, origin);
  }
  importVerified(
    actor: PluginActor,
    cmd: Pick<DraftCommand<"plugin.draft.import">, "workspaceId" | "commandId" | "replace">,
    bundle: PluginSourceBundle,
    origin?: PluginSourceOrigin,
  ) {
    const data = this.#transfers.verify(bundle);
    const { workspaceId, commandId } = cmd;
    const base = cmd.replace;
    // A reviewed update replaces the whole source tree, without implicitly
    // activating it or adopting the sender's identity, settings or permissions.
    const current = base ? this.#get(actor, workspaceId, base.draftId) : undefined;
    if (base && current) {
      if (origin) {
        const from = current.draft.sourceOrigin;
        if (
          !from ||
          !samePluginSource(origin, from) ||
          origin.sourceDigest === from.sourceDigest ||
          from.sourceDigest !== this.exportSource(actor, workspaceId, base.draftId, from.revision).sourceDigest
        )
          reject("draft_conflict");
      }
      if (current.owner !== actor.id) reject("permission_denied");
      if (
        current.draft.revision !== base.revision ||
        current.draft.sourceDigest !== base.sourceDigest ||
        data.sourceDigest === base.sourceDigest
      )
        reject("draft_conflict");
    }
    const draftId =
      base?.draftId ??
      this.create(actor, { type: "plugin.draft.create", workspaceId, commandId, title: data.title }).draftId;
    const { files, deletes } = pluginSourceChanges(current?.draft.files ?? [], data.files);
    const sources = new Map(data.files.map((f) => [f.path, f.source]));
    for (const file of files) {
      const text = sources.get(file.path);
      if (text === undefined || this.#putSource(actor.id, workspaceId, draftId, text).blobId !== file.blobId)
        reject("digest_mismatch");
    }
    return this.checkpoint(
      actor,
      {
        type: "plugin.draft.checkpoint",
        workspaceId,
        draftId,
        commandId,
        baseRevision: base?.revision ?? 0,
        ...(base
          ? { editingBase: { hostId: base.hostId, dataEpoch: base.dataEpoch, sourceDigest: base.sourceDigest } }
          : {}),
        files,
        deletes,
      },
      true,
      origin,
    );
  }

  #trackActivity(workspace: string, owner: string, changed: string, removed = false) {
    const store = this.#ctx.repo.plugins;
    const id = owner.slice(6);
    const record = store.record(workspace, "activity", id);
    const current = record?.data as { id: string; recent?: string[] } | undefined;
    const previous = current?.recent ?? (current ? [current.id] : []);
    const recent = previous.filter((key) => key !== changed);
    if (!removed) recent.unshift(changed);
    if (!recent.length && removed) {
      // Earlier Hosts stored only the most recent ID.
      recent.push(...store.draftSummaries(workspace, owner).map((d) => d.draftId));
    }
    if (!recent.length) store.eraseRecord(workspace, "activity", id);
    else
      store.saveRecord({
        workspace,
        owner,
        kind: "activity",
        id,
        data: { id: recent[0], recent: recent.slice(0, 100) },
      });
  }

  conversationDrafts(actor: PluginActor, workspace: string, agentId: string) {
    const owner = this.#ctx.conversationOwner(actor, workspace, agentId);
    const activity = this.#ctx.repo.plugins.record(workspace, "activity", agentId)?.data as
      | { id: string; recent?: string[] }
      | undefined;
    const order = new Map((activity?.recent ?? (activity ? [activity.id] : [])).map((id, i) => [id, i]));
    const items = this.#ctx.repo.plugins.draftSummaries(workspace, owner);
    items.sort((a, b) => (order.get(a.draftId) ?? 100) - (order.get(b.draftId) ?? 100));
    return { items, seq: this.#ctx.changesFor(actor, workspace, -1).seq };
  }

  #save(
    owner: string,
    draft: PluginDraft,
    commandId?: string,
    changes?: Parameters<typeof recordBuildPhase>[3],
    detail?: PluginDraftProgress["detail"],
  ) {
    const prior = this.#ctx.repo.plugins.record(draft.workspaceId, "draft", draft.draftId);
    const previous = prior?.owner === owner ? (prior.data as PluginDraft) : undefined;
    const next = withDraftProgress(draft, previous, detail);
    const { workspaceId: workspace, draftId: id, revision, status } = next;
    recordBuildPhase(this.#ctx, owner, next, changes);
    this.#ctx.repo.plugins.saveRecord({ workspace, owner, kind: "draft", id, data: next });
    if (commandId && owner.startsWith("agent:")) {
      this.#trackActivity(workspace, owner, id);
    }
    this.#ctx.notify(owner, {
      type: "plugin.draft.changed",
      workspaceId: workspace,
      resourceId: id,
      revision,
      status,
      ...(commandId ? { commandId } : {}),
    });
  }

  create(actor: PluginActor, cmd: DraftCommand<"plugin.draft.create">) {
    if (this.#ctx.repo.plugins.countDrafts(cmd.workspaceId, actor.id) >= 100) reject("quota_exceeded");
    const draftId = newId("pd");
    if (actor.upstream)
      this.#ctx.repo.plugins.saveRecord(
        {
          workspace: cmd.workspaceId,
          id: draftId,
          kind: "draftScope",
          owner: actor.id,
          data: actor.delegation,
        },
        true,
      );
    this.#save(
      actor.id,
      { workspaceId: cmd.workspaceId, draftId, revision: 0, title: cmd.title, status: "editing", files: [] },
      cmd.commandId,
    );
    return { draftId, revision: "0" };
  }

  remove(actor: PluginActor, cmd: DraftCommand<"plugin.draft.delete">) {
    const { workspaceId: workspace, draftId: id, revision, commandId } = cmd;
    const { draft, owner } = this.#get(actor, workspace, id);
    const expected = cmd.agentId === undefined ? actor.id : this.#ctx.conversationOwner(actor, workspace, cmd.agentId);
    if (actor.kind !== "operator" || expected !== owner) reject("permission_denied");
    if (draft.revision !== revision) reject("draft_conflict");
    const delegated = !!this.#ctx.repo.plugins.record(workspace, "draftScope", id);
    this.#ctx.repo.plugins.deleteDraft(workspace, owner, id, this.#ctx.now());
    for (const row of this.#ctx.repo.plugins.records("sync", workspace))
      if (row.owner === owner && row.id.endsWith(["", id].join("/")))
        this.#ctx.repo.plugins.eraseRecord(workspace, "sync", row.id);
    if (cmd.agentId !== undefined) this.#trackActivity(workspace, owner, id, true);
    this.#runs.invalidate(workspace, id, "previews");
    this.#ctx.repo.afterCommit(() => {
      this.#queue.delete(id);
      this.#building.get(id)?.abort();
      this.#ctx.options.build.close?.(workspace, id);
    });
    this.#ctx.notify(owner, {
      workspaceId: workspace,
      type: "plugin.access.changed",
      resourceId: delegated ? "workspace" : id,
      revision,
      status: "revoked",
      commandId,
    });
    return { draftId: id };
  }

  upload(actor: PluginActor, workspace: string, id: string, source: string) {
    const { owner } = this.#get(actor, workspace, id);
    if (owner !== actor.id || actor.readOnly) reject("permission_denied");
    return this.#ctx.repo.write(() => this.#putSource(owner, workspace, id, source));
  }
  #putSource(owner: string, workspace: string, id: string, source: string) {
    if (Buffer.byteLength(source) > pluginSourceLimits.fileBytes) reject("quota_exceeded");
    const blobId = digestOf(source);
    const ref = bound(id, blobId);
    if (!this.#ctx.repo.plugins.record(workspace, "source", ref)) {
      const store = this.#ctx.repo.plugins;
      const full = () => {
        const usage = store.usage(workspace, "source", owner);
        return usage.count >= 2048 || usage.bytes + Buffer.byteLength(JSON.stringify(source)) > 32 * 1024 * 1024;
      };
      if (full()) {
        store.expireUploads(workspace, owner, this.#ctx.now());
        if (full()) reject("quota_exceeded");
      }
      this.#ctx.repo.plugins.saveRecord({ workspace, owner, kind: "source", id: ref, data: source }, true);
    }
    this.#ctx.repo.plugins.saveRecord({
      workspace,
      owner,
      kind: "upload",
      id: ref,
      data: { expiresAt: this.#ctx.now() + 600000 },
    });
    return { blobId };
  }

  checkpoint(
    actor: PluginActor,
    cmd: DraftCommand<"plugin.draft.checkpoint">,
    transferred = false,
    origin?: PluginSourceOrigin,
  ) {
    const { workspaceId: workspace, draftId: id } = cmd;
    if (this.#ctx.safety(workspace).enabled) reject("permission_denied");
    const { draft, owner } = this.#get(actor, workspace, id);
    if (owner !== actor.id) reject("permission_denied");
    if (draft.revision !== cmd.baseRevision) reject("draft_conflict");
    // Recheck inside the checkpoint transaction. A restore can reuse a
    // revision between the author's last read and the final upload.
    const base = cmd.editingBase;
    if (
      base &&
      (base.hostId !== this.#ctx.options.hostId ||
        base.dataEpoch !== this.#ctx.options.dataEpoch ||
        base.sourceDigest !== sourceDigest(draft.files) ||
        (draft.sourceDigest !== undefined && draft.sourceDigest !== base.sourceDigest))
    )
      reject("draft_conflict");
    const files = new Map(draft.files.map((file) => [file.path, file.blobId]));
    const changed = [...cmd.deletes, ...cmd.files.map((file) => file.path)];
    if (!changed.length || new Set(changed).size !== changed.length) reject("draft_conflict");
    for (const path of cmd.deletes) if (!files.delete(path)) reject("draft_conflict");
    for (const file of cmd.files) files.set(file.path, file.blobId);
    // Enforce quotas on the final revision. Count every path even when two
    // files share a blob. Replacing files at the limit is one atomic change.
    if (files.size > pluginSourceLimits.files) reject("quota_exceeded");
    if (!validPluginPaths([...files.keys()])) reject("draft_conflict");
    let bytes = 0;
    for (const blobId of files.values()) {
      const record = this.#ctx.repo.plugins.record(workspace, "source", bound(id, blobId));
      if (!record || record.owner !== owner) reject("not_found");
      if (typeof record.data !== "string" || digestOf(record.data) !== blobId) reject("digest_mismatch");
      const size = Buffer.byteLength(record.data);
      bytes += size;
      if (size > pluginSourceLimits.fileBytes || bytes > pluginSourceLimits.bytes) reject("quota_exceeded");
    }
    const revision = draft.revision + 1;
    if (this.#ctx.repo.plugins.usage(workspace, "revision", owner).count >= 4096) reject("quota_exceeded");
    const nextFiles = [...files].map(([path, blobId]) => ({ path, blobId }));
    const digest = sourceDigest(nextFiles);
    const buildId = newId("pb");
    const next: StoredDraft = { ...draft, revision, files: nextFiles, buildId, sourceDigest: digest, status: "queued" };
    if (transferred) next.transferred = true;
    if (origin) next.sourceOrigin = { ...origin, revision };
    if (actor.kind === "agent") next.draftSession = digestOf(actor.session);
    delete next.diagnostic;
    delete next.retainedRevisions;
    delete next.repairBuild;
    const store = this.#ctx.repo.plugins;
    for (const file of cmd.files) store.eraseRecord(workspace, "upload", bound(id, file.blobId));
    store.saveRecord({ workspace, owner, kind: "revision", id: key(id, revision), data: next }, true);
    if (revision > 30) {
      const live = this.#runs.previewRevisions(workspace, id);
      if (draft.previewRevision) live.push(draft.previewRevision);
      if (next.sourceOrigin) live.push(next.sourceOrigin.revision);
      const installed = store.record(workspace, "installation", id)?.data as PluginPackage | undefined;
      if (installed?.draftRevision) live.push(installed.draftRevision);
      next.retainedRevisions = store.collectDraft(workspace, owner, id, revision - 29, live, this.#ctx.now());
    }
    const single = cmd.files.length === 1 ? cmd.files[0]?.path : undefined;
    this.#save(owner, next, cmd.commandId, {
      saved: cmd.files.length,
      removed: cmd.deletes.length,
      ...(single ? { fileIndex: nextFiles.findIndex((file) => file.path === single) } : {}),
    });
    this.#ctx.repo.afterCommit(() => this.#schedule(owner, next, actor));
    return { draftId: id, revision: String(revision), sourceDigest: digest, buildId };
  }

  fork(actor: PluginActor, cmd: DraftCommand<"plugin.draft.fork">) {
    const { workspaceId: workspace, draftId, revision, title, commandId } = cmd;
    const { owner, files } = this.#revisionSnapshot(actor, workspace, draftId, revision);
    const copy = this.create(actor, { type: "plugin.draft.create", workspaceId: workspace, title, commandId });
    for (const { blobId } of files) {
      const source = this.#ctx.repo.plugins.record(workspace, "source", bound(draftId, blobId));
      if (source?.owner !== owner || typeof source.data !== "string" || digestOf(source.data) !== blobId)
        reject("digest_mismatch");
      this.#putSource(actor.id, workspace, copy.draftId, source.data);
    }
    if (!files.length) return copy;
    return this.checkpoint(
      actor,
      {
        type: "plugin.draft.checkpoint",
        workspaceId: workspace,
        draftId: copy.draftId,
        commandId,
        baseRevision: 0,
        files,
        deletes: [],
      },
      true,
    );
  }

  resumeOrCancel(actor: PluginActor, cmd: DraftCommand<"plugin.draft.retry" | "plugin.draft.cancel">) {
    const { workspaceId, draftId, revision } = cmd;
    const { draft, owner } = this.#get(actor, workspaceId, draftId);
    if (draft.revision !== revision) reject("draft_conflict");
    if (cmd.type === "plugin.draft.cancel") {
      if (!inProgress(draft)) reject("draft_conflict");
      const cancelled: PluginDraft = { ...draft, status: "cancelled" };
      delete cancelled.buildId;
      this.#save(owner, cancelled, cmd.commandId);
      this.#ctx.repo.afterCommit(() => {
        this.#queue.delete(draftId);
        this.#building.get(draftId)?.abort();
      });
      return { draftId, revision: String(revision) };
    }
    if (this.#ctx.safety(workspaceId).enabled) reject("permission_denied");
    const head = this.#inspect(draft, owner);
    if (!["interrupted", "failed", "cancelled"].includes(head.status)) reject("draft_conflict");
    if (head.diagnostic?.code === "digest_mismatch" && (head.diagnostic.retry === "edit" || !head.repairBuild))
      reject("digest_mismatch");
    const buildId = newId("pb");
    const next: PluginDraft = { ...head, status: "queued", buildId };
    delete next.diagnostic;
    this.#save(owner, next, cmd.commandId);
    this.#ctx.repo.afterCommit(() => this.#schedule(owner, next, actor));
    return { draftId, revision: String(revision), buildId };
  }

  #drain() {
    for (const [id, start] of this.#queue) {
      if (this.#closed || this.#building.size >= 2) return;
      if (this.#building.has(id)) continue;
      this.#queue.delete(id);
      start();
    }
  }

  #schedule(owner: string, draft: PluginDraft, caller: PluginActor) {
    if (this.#closed) return;
    // A human retry keeps the live author's shared synthetic sample. The
    // operator still authorizes the build. A departed author's draft gets
    // an operator-only sample, with no transfer of controls or preferences.
    const author =
      caller.kind === "operator" && caller.id !== owner ? this.#ctx.options.resolve(owner, draft.workspaceId) : null;
    const sample =
      author?.kind === "agent" &&
      !author.readOnly &&
      author.id === owner &&
      this.#ctx.mayReadDraft(author, draft.workspaceId, draft.draftId)
        ? author
        : caller;
    this.#building.get(draft.draftId)?.abort();
    this.#queue.set(draft.draftId, () => this.#build(owner, draft, caller, sample));
    this.#drain();
  }

  #build(owner: string, draft: StoredDraft, caller: PluginActor, sample: PluginActor) {
    const live = (actor: PluginActor) => {
      const current = this.#ctx.options.resolve(actor.id, draft.workspaceId);
      return (
        current?.id === actor.id &&
        current.kind === actor.kind &&
        !current.readOnly &&
        current.session === actor.session
      );
    };
    const authorized = () => live(caller) && (caller === sample || live(sample));
    const id = draft.draftId;
    const job = new AbortController();
    this.#building.set(id, job);
    const signal = job.signal;
    const current = () => {
      // A cancelled child can finish closing after the Host has closed SQLite.
      if (this.#closed || signal.aborted) return false;
      const record = this.#ctx.repo.plugins.record(draft.workspaceId, "draft", id);
      const head = record?.data as PluginDraft | undefined;
      return (
        record?.owner === owner &&
        head?.revision === draft.revision &&
        head.buildId === draft.buildId &&
        inProgress(head)
      );
    };
    const fail = (diagnostic: NonNullable<PluginDraft["diagnostic"]>) => {
      if (!current()) return;
      const status = diagnostic.code === "interrupted" ? "interrupted" : "failed";
      this.#ctx.repo.write(() => this.#save(owner, { ...draft, status, diagnostic }));
    };
    const revoked = () => {
      try {
        fail({ code: "scope_changed", retry: "reauthorize" });
      } finally {
        job.abort();
      }
    };
    const watches = [...new Set([caller, sample])]
      .filter((actor) => actor.browserSession)
      .map((actor) => this.#ctx.watchSource(actor, draft.workspaceId, revoked));
    const build = async () => {
      if (!current()) return;
      const { workspaceId: workspace, revision } = draft;
      if (!authorized()) return fail({ code: "scope_changed", retry: "reauthorize" });
      this.#ctx.repo.write(() => this.#save(owner, { ...draft, status: "checking" }, undefined, undefined, "sources"));
      if (draft.sourceDigest && draft.sourceDigest !== sourceDigest(draft.files))
        return fail({ code: "digest_mismatch", retry: "edit" });
      const files = new Map<string, string>();
      let bytes = 0;
      for (const { path, blobId } of draft.files) {
        const record = this.#ctx.repo.plugins.record(workspace, "source", bound(id, blobId));
        if (record?.owner !== owner || typeof record.data !== "string" || digestOf(record.data) !== blobId) {
          return fail({ code: "digest_mismatch", retry: "edit" });
        }
        bytes += Buffer.byteLength(record.data);
        if (bytes > pluginSourceLimits.bytes) return fail({ code: "quota_exceeded", retry: "edit" });
        files.set(path, record.data);
      }
      if (!current()) return;
      this.#ctx.repo.write(() => this.#save(owner, { ...draft, status: "building" }, undefined, undefined, "types"));
      const store = this.#ctx.repo.plugins;
      const revisionId = key(id, revision);
      const existing = store.record(workspace, "build", revisionId);
      const canRepair = () => {
        if (!existing) return !draft.repairBuild && !store.record(workspace, "build", revisionId);
        if (
          existing.owner !== owner ||
          !draft.repairBuild ||
          draft.repairBuild !== digestOf(JSON.stringify(existing.data))
        )
          return false;
        const row = store.record(workspace, "revision", revisionId);
        const snapshot = row?.data as PluginDraft | undefined;
        return (
          row?.owner === owner &&
          snapshot?.draftId === id &&
          snapshot.workspaceId === workspace &&
          snapshot.revision === revision &&
          snapshot.sourceDigest === draft.sourceDigest &&
          Array.isArray(snapshot.files) &&
          sourceDigest(snapshot.files) === draft.sourceDigest &&
          JSON.stringify(store.record(workspace, "build", revisionId)) === JSON.stringify(existing)
        );
      };
      if (!canRepair()) return fail({ code: "digest_mismatch", retry: "edit" });
      const result = await this.#ctx.options.build(files, signal, {
        workspace,
        owner,
        draft: id,
      });
      if (!current()) return;
      if (!result.ok) return fail(result.diagnostic);
      if (!pluginSessionPolicy(sample).compiledFeatures.includes("private-script"))
        return fail({ code: "unsupported_channel", retry: "edit" });
      if (existing) {
        if (!canRepair()) return fail({ code: "digest_mismatch", retry: "edit" });
        // A repair preserves the original revision, lock and immutable build
        // record. A compiler change requires a new checkpoint and review.
        const prior = existing.data as Compiled;
        if (
          !draft.sourceDigest ||
          existing.owner !== owner ||
          !prior?.ok ||
          !prior.script ||
          prior.lockDigest !== draft.lockDigest ||
          prior.lockDigest !== result.lockDigest ||
          prior.digest !== result.digest ||
          programDigest(prior) !== result.digest ||
          programDigest(result) !== result.digest
        )
          return fail({ code: "digest_mismatch", retry: "edit" });
      }
      if (!authorized()) return fail({ code: "scope_changed", retry: "reauthorize" });
      this.#ctx.repo.write(() => this.#save(owner, { ...draft, status: "sampling" }, undefined, undefined, "sample"));
      const pkg = previewPackage(draft, revision, result);
      const prepared = await this.#runs.prepareScript(sample, pkg, result.program, signal, draft.runId);
      if (!current()) return;
      if (!authorized()) return fail({ code: "scope_changed", retry: "reauthorize" });
      this.#ctx.repo.write(() => {
        if (!current()) return;
        if (!canRepair()) reject("digest_mismatch");
        this.#save(owner, { ...draft, status: "sampling" }, undefined, undefined, "finalizing");
        storeProgram(this.#ctx.repo.plugins, workspace, id, owner, result.script, result.program, this.#ctx.now());
        const { runId } = this.#runs.sample(sample, pkg, draft.runId, prepared);
        const built: Compiled = {
          ok: true,
          digest: result.digest,
          lockDigest: result.lockDigest,
          script: result.script,
        };
        if (!existing)
          this.#ctx.repo.plugins.saveRecord(
            {
              workspace,
              owner,
              kind: "build",
              id: key(id, revision),
              data: { ...built, ...(draft.buildId ? { buildRef: diagnosticRef(workspace, draft.buildId) } : {}) },
            },
            true,
          );
        const {
          repairBuild: _repair,
          actionPermissions: _grants,
          textPreview: _text,
          scriptActions: _previous,
          selectionActions: _selection,
          previewSource: _source,
          ...state
        } = draft;
        this.#save(owner, {
          ...state,
          scriptActions: pkg.installation.actions,
          actionPermissions: actionPermissions(pkg, pkg.installation.actions),
          ...selectionActions(pkg),
          status: "ready",
          runId,
          previewRevision: revision,
          previewDigest: result.digest,
          previewAction: primaryAction(pkg),
          ...textPreview(pkg),
          previewSource: programSource(pkg, [primaryAction(pkg)]),
          lockDigest: result.lockDigest,
        });
        this.#ctx.notify(owner, {
          type: "plugin.preview.ready",
          workspaceId: workspace,
          resourceId: id,
          revision,
          status: "ready",
        });
      });
    };
    void Promise.resolve()
      .then(build)
      .catch((error: unknown) => {
        const reason = error instanceof Error ? ("code" in error ? error.code : error.message) : null;
        const code =
          reason === "digest_mismatch" ||
          reason === "quota_exceeded" ||
          reason === "isolation_unavailable" ||
          reason === "interrupted" ||
          reason === "runner_timeout" ||
          reason === "scope_changed" ||
          reason === "unsupported_channel"
            ? reason
            : "health_failed";
        fail({
          code,
          retry:
            code === "scope_changed"
              ? "reauthorize"
              : code === "isolation_unavailable" || code === "runner_timeout" || code === "interrupted"
                ? "refresh"
                : "edit",
        });
      })
      .finally(() => {
        for (const watch of watches) watch.close();
        this.#building.delete(id);
        this.#drain();
      });
  }

  #compiled(actor: PluginActor, workspace: string, id: string, revision: number, activation = false) {
    const { draft, owner } = this.#get(actor, workspace, id);
    const record = this.#ctx.repo.plugins.record(workspace, "build", key(id, revision));
    if (!record || record.owner !== owner) reject("not_found");
    const result = record.data as Compiled;
    if (!result.ok || result.digest !== programDigest(result)) reject("digest_mismatch");
    const pkg = previewPackage(draft, revision, result);
    if (activation) this.#catalog.guardActivation(actor, pkg);
    else this.#catalog.guard(actor, pkg);
    return { pkg, owner, draft };
  }

  textTrial(actor: PluginActor, workspace: string, request: PluginTextTrial, signal: AbortSignal) {
    const { draftId, revision, digest, actionId } = request;
    const checked = () => {
      const current = this.#ctx.actor(actor.id, workspace, "approve");
      if (current.session !== actor.session) reject("scope_changed");
      const { pkg, draft } = this.#compiled(current, workspace, draftId, revision);
      if (
        draft.previewRevision !== revision ||
        draft.previewDigest !== digest ||
        pkg.installation.digest !== digest ||
        primaryAction(pkg) !== actionId ||
        !textPreview(pkg).textPreview
      )
        reject("scope_changed");
      return pkg;
    };
    return this.#runs.textTrial(actor, workspace, request, signal, checked);
  }
  preview(actor: PluginActor, cmd: DraftCommand<"plugin.preview.start">) {
    const { workspaceId, draftId, revision } = cmd;
    const { pkg } = this.#compiled(actor, workspaceId, draftId, revision);
    // A separate CLI or comparison trial must never retire the conversation's
    // last good view. Only a successful replacement checkpoint may do so.
    const actionId = cmd.actionId ?? primaryAction(pkg);
    const action = pluginAction(pkg, actionId);
    return this.#runs.invoke(
      actor,
      pkg,
      {
        type: "plugin.invoke",
        workspaceId,
        commandId: cmd.commandId,
        installationId: draftId,
        generation: revision,
        actionId,
        input: cmd.input === undefined ? sampleInput(action) : cmd.input,
        resourceRefs: [],
      },
      { preview: cmd.mode },
    );
  }

  // Confirm the exact preview in a single operator transaction. Reuse the
  // approval path so its generation, artifact and retained-data checks apply.
  keep(actor: PluginActor, cmd: DraftCommand<"plugin.keep">) {
    const { workspaceId, draftId, revision, digest, actionId, runId, commandId } = cmd;
    const { draft, pkg, owner } = this.#compiled(actor, workspaceId, draftId, revision, true);
    if (
      actor.kind !== "operator" ||
      !this.project(draft, owner).quickKeep ||
      draft.revision !== revision ||
      draft.previewRevision !== revision ||
      draft.runId !== runId ||
      draft.previewDigest !== digest ||
      !pkg.script ||
      pkg.script.actions.length !== 1 ||
      pkg.script.state ||
      !textPreview(pkg).textPreview ||
      this.#catalog.initialGeneration(workspaceId, draftId, actor.id) !== 0
    )
      reject("consent_expired");
    const run = this.#runs.inspect(actor, workspaceId, runId);
    if (
      run.installationId !== draftId ||
      run.generation !== revision ||
      run.actionId !== actionId ||
      run.mode !== "sample" ||
      run.status !== "succeeded" ||
      typeof run.result !== "string"
    )
      reject("consent_expired");
    const { proposalId } = this.propose(actor, {
      type: "plugin.propose",
      workspaceId,
      draftId,
      revision,
      digest,
      commandId,
      requestedActions: [actionId],
    });
    const scope = { workspaceId, digest, commandId, expectedGeneration: 0 };
    const prepared = this.approve(actor, { type: "plugin.prepare", proposalId, ...scope });
    if (!("operationId" in prepared) || !prepared.operationId) reject("consent_expired");
    return this.approve(actor, { type: "plugin.activate", operationId: prepared.operationId, ...scope });
  }

  propose(actor: PluginActor, cmd: DraftCommand<"plugin.propose">) {
    const { workspaceId: workspace, draftId, revision, digest, requestedActions } = cmd;
    const { pkg, owner } = this.#compiled(actor, workspace, draftId, revision);
    if (
      digest !== pkg.installation.digest ||
      !requestedActions.length ||
      new Set(requestedActions).size !== requestedActions.length ||
      requestedActions.some((id) => !pkg.installation.actions.includes(id))
    )
      reject("scope_changed");
    const previous = this.#ctx.repo.plugins.record(workspace, "installation", draftId)?.data as
      | PluginPackage
      | undefined;
    if (previous && !this.#catalog.find(actor, workspace, draftId)) reject("not_found");
    if (previous?.installation.pinned) reject("generation_conflict");
    this.#ctx.repo.plugins.collectApprovals(workspace, this.#ctx.now());
    const proposal: PluginProposal = {
      ...retainedData(this.#ctx.repo.plugins, previous?.installation),
      ...(pkg.script?.stateKeys ? { stateKeys: pkg.script.stateKeys } : {}),
      source: programSource(pkg, requestedActions),
      ...(pkg.script
        ? {
            entry: "script",
            actionPermissions: actionPermissions(pkg, requestedActions),
            capabilities: scriptPermissions(pkg, requestedActions),
          }
        : {}),
      workspaceId: workspace,
      draftId,
      revision,
      digest,
      requestedActions,
      proposalId: newId("pp"),
      expectedGeneration:
        previous?.installation.generation ?? this.#catalog.initialGeneration(workspace, draftId, actor.id),
      expiresAt: this.#ctx.now() + 5 * 60_000,
    };
    this.#ctx.repo.plugins.saveRecord(
      { workspace, owner, kind: "proposal", id: proposal.proposalId, data: proposal },
      true,
    );
    this.#ctx.notify(owner, {
      type: "plugin.draft.changed",
      workspaceId: workspace,
      resourceId: draftId,
      revision,
      status: "proposed",
      commandId: cmd.commandId,
    });
    return { proposalId: proposal.proposalId, expiresAt: String(proposal.expiresAt) };
  }

  reviewProposal(actor: PluginActor, proposal: PluginProposal, current?: PluginPackage): PluginProposal {
    if (actor.kind === "operator" && actor.id === "local-operator" && !actor.browserSession && !actor.readOnly) {
      const systemReview = updateReview(
        this.#ctx,
        actor,
        current,
        proposal,
        this.#runs.serviceLeases(proposal.workspaceId),
      );
      if (systemReview) proposal = { ...proposal, systemReview };
    }
    if (
      actor.kind !== "operator" ||
      !current ||
      !current.subjects.includes(actor.id) ||
      current.installation.generation !== proposal.expectedGeneration ||
      current.installation.status === "removed" ||
      !hasPrivateState(current) ||
      !proposal.capabilities?.includes("state.read")
    )
      return proposal;
    try {
      const { pkg } = this.#compiled(actor, proposal.workspaceId, proposal.draftId, proposal.revision);
      if (pkg.installation.digest !== proposal.digest) return proposal;
      pkg.installation.actions = proposal.requestedActions;
      if (!hasPrivateState(pkg)) return proposal;
      const { review } = upgradeState(current, pkg, actor.id, this.#ctx.repo.plugins, proposal.proposalId);
      return review ? { ...proposal, stateChange: review } : proposal;
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      if (
        error.code === "state_conflict" &&
        !this.#ctx.repo.plugins.stateLocked(proposal.workspaceId, proposal.draftId)
      )
        return { ...proposal, stateConflict: true };
      // Losing execution rights must not block the editor or expose stored fields.
      return proposal;
    }
  }

  proposal(actor: PluginActor, workspace: string, id: string, reviewState = false) {
    const row = this.#ctx.repo.plugins.record(workspace, "proposal", id);
    if (!row || !this.#ctx.mayInspect(actor, row.owner)) reject("not_found");
    const proposal = row.data as PluginProposal;
    if (!this.#ctx.mayReadDraft(actor, workspace, proposal.draftId)) reject("not_found");
    return reviewState
      ? this.reviewProposal(actor, proposal, this.#catalog.find(actor, workspace, proposal.draftId))
      : proposal;
  }

  /** Preflight can import trusted code. Persist each intent first. A retry
   * after interruption needs a fresh review, even after a Host restart. */
  async stageActivation(actor: PluginActor, cmd: DraftCommand<"plugin.activate">) {
    const { workspaceId: workspace, operationId: id, commandId } = cmd;
    const { repo } = this.#ctx;
    const row = repo.plugins.record(workspace, "operation", id);
    type Pending = PluginProposal & {
      systemBinding?: string;
      started?: { commandId: string; modules: TrustedVersion[] };
    };
    const operation = row?.data as Pending | undefined;
    if (!operation?.systemBinding) return;
    if (
      row?.owner !== actor.id ||
      operation.workspaceId !== workspace ||
      operation.digest !== cmd.digest ||
      operation.expectedGeneration !== cmd.expectedGeneration
    )
      reject("permission_denied");
    if (operation.started) reject("outcome_unknown");
    const { draftId, revision, expectedGeneration, digest } = operation;
    let released: { snapshot: ServiceLease[]; resume: ServiceLease[] } | undefined;
    const check = () => {
      const live = this.#ctx.authorize(actor.id, cmd);
      const current = repo.plugins.record(workspace, "operation", id)?.data as Pending | undefined;
      if (
        live.session !== actor.session ||
        !current ||
        current.systemBinding !== operation.systemBinding ||
        (current.started && current.started.commandId !== commandId) ||
        current.expiresAt <= this.#ctx.now()
      )
        reject("consent_expired");
      const prior = this.#catalog.lookup(live, workspace, draftId);
      if (released) this.#runs.checkReleasedServices(live, workspace, released.snapshot);
      if (
        updateReview(this.#ctx, live, prior, operation, released?.snapshot ?? this.#runs.serviceLeases(workspace))
          ?.binding !== operation.systemBinding
      )
        reject("consent_expired");
      this.#catalog.guard(live, prior);
      return prior;
    };
    const prior = check();
    const { runtime, operator } = checkSystemTrust(this.#ctx, actor, prior);
    const { pkg } = this.#compiled(actor, workspace, draftId, revision, true);
    if (
      !pkg.script ||
      pkg.installation.digest !== digest ||
      !pkg.script.actions.some((a) => operation.requestedActions.includes(a.id) && a.entries[0]?.kind === "host")
    )
      reject("scope_changed");
    let swap: TrustedSwap;
    try {
      swap = await runtime.stage({
        hostId: this.#ctx.options.hostId,
        dataEpoch: this.#ctx.options.dataEpoch,
        workspace,
        operator,
        installation: draftId,
        expectedGeneration,
        digest,
        previousDigest: prior.installation.digest,
        check,
        releaseServices: async () => {
          check();
          const snapshot = this.#runs.serviceLeases(workspace);
          if (!snapshot.length) reject("generation_conflict");
          released = await this.#runs.releaseServices(actor, workspace, snapshot);
        },
        resolve: ({ installation, generation, digest: loaded }) => {
          check();
          const pending = installation === draftId;
          const member = pending ? pkg : this.#catalog.lookup(actor, workspace, installation);
          if (!pending) {
            if (member.installation.generation !== generation || member.installation.digest !== loaded)
              reject("generation_conflict");
            checkSystemTrust(this.#ctx, actor, member);
            this.#catalog.guardActivation(actor, member);
          }
          if (!member.script) reject("incompatible_contract");
          return {
            installation,
            generation: pending ? expectedGeneration + 1 : generation,
            digest: member.installation.digest,
            program: loadProgram(repo.plugins, workspace, installation, member.script),
          };
        },
        starting: ({ installation, generation, digest }) =>
          repo.write(() => {
            check();
            operation.started ??= { commandId, modules: [] };
            operation.started.modules.push({ installation, generation, digest });
            repo.plugins.saveRecord({ workspace, kind: "operation", id, owner: actor.id, data: operation });
          }),
      });
    } catch (error) {
      if (operation.started) reject("outcome_unknown");
      if (error instanceof CommandError) throw error;
      reject("health_failed");
    }
    return {
      discard: swap.discard,
      activate: () => {
        try {
          swap.check();
        } catch {
          reject(operation.started ? "outcome_unknown" : "consent_expired");
        }
        return this.approve(this.#ctx.authorize(actor.id, cmd), cmd, swap, released);
      },
    };
  }

  approve(
    actor: PluginActor,
    cmd: DraftCommand<"plugin.prepare" | "plugin.activate">,
    swap?: TrustedSwap,
    released?: { snapshot: ServiceLease[]; resume: ServiceLease[] },
  ) {
    const workspace = cmd.workspaceId;
    const prepare = cmd.type === "plugin.prepare";
    const id = prepare ? cmd.proposalId : cmd.operationId;
    const kind = prepare ? "proposal" : "operation";
    const row = this.#ctx.repo.plugins.record(workspace, kind, id);
    if (
      actor.kind !== "operator" ||
      !row ||
      !(prepare ? this.#ctx.mayInspect(actor, row.owner) : row.owner === actor.id)
    )
      reject("not_found");
    const proposal = row.data as PluginProposal & {
      retainedData?: "restore" | "discard";
      stateRevision?: string;
      stateReview?: string;
      systemBinding?: string;
      approvalRef?: string;
    };
    const choice = prepare ? cmd.retainedData : proposal.retainedData;
    if (prepare && !!proposal.stateKeys !== !!cmd.acceptStateKeys) reject("consent_expired");
    if (proposal.expiresAt <= this.#ctx.now()) reject("consent_expired");
    const { draftId, revision, digest, expectedGeneration } = proposal;
    const { pkg, owner } = this.#compiled(actor, workspace, draftId, revision, true);
    if (
      proposal.digest !== cmd.digest ||
      pkg.installation.digest !== digest ||
      proposal.entry !== pkg.installation.entry ||
      JSON.stringify(proposal.stateKeys) !== JSON.stringify(pkg.script?.stateKeys) ||
      proposal.requestedActions.some((id) => !pkg.installation.actions.includes(id)) ||
      (proposal.actionPermissions &&
        JSON.stringify(proposal.actionPermissions) !==
          JSON.stringify(actionPermissions(pkg, proposal.requestedActions))) ||
      (proposal.capabilities &&
        JSON.stringify(proposal.capabilities) !== JSON.stringify(scriptPermissions(pkg, proposal.requestedActions))) ||
      ((proposal.source === "selection" || proposal.source === "state") && !proposal.capabilities) ||
      proposal.source !== programSource(pkg, proposal.requestedActions)
    )
      reject("digest_mismatch");
    pkg.installation.actions = proposal.requestedActions;
    delete pkg.installation.selectionActions;
    Object.assign(pkg.installation, selectionActions(pkg, proposal.requestedActions));
    if (!proposal.requestedActions.includes("open")) delete pkg.installation.view;
    const previous = this.#ctx.repo.plugins.record(workspace, "installation", draftId)?.data as
      | PluginPackage
      | undefined;
    if (
      expectedGeneration !== cmd.expectedGeneration ||
      (previous?.installation.generation ?? this.#catalog.initialGeneration(workspace, draftId, actor.id)) !==
        expectedGeneration
    )
      reject("generation_conflict");
    if (previous && !previous.subjects.includes(actor.id)) reject("permission_denied");
    if (previous?.installation.pinned) reject("generation_conflict");
    if (released) this.#runs.checkReleasedServices(actor, workspace, released.snapshot);
    const systemBinding = updateReview(
      this.#ctx,
      actor,
      previous,
      proposal,
      released?.snapshot ?? this.#runs.serviceLeases(workspace),
    )?.binding;
    if (
      systemBinding !== (prepare ? cmd.systemReview : proposal.systemBinding) ||
      (!prepare && !!systemBinding !== !!swap)
    )
      reject("consent_expired");
    const store = this.#ctx.repo.plugins;
    checkRetainedData(store, previous?.installation, proposal.retainedBytes, choice);
    let stateRevision: string | undefined;
    const stateReview = prepare ? cmd.stateReview : proposal.stateReview;
    let requiredReview: string | undefined;
    if (choice !== "discard") {
      if (previous && previous.installation.status !== "removed" && hasPrivateState(previous) && hasPrivateState(pkg)) {
        const plan = upgradeState(previous, pkg, actor.id, store, proposal.proposalId);
        stateRevision = plan.revision;
        requiredReview = plan.review?.review;
      } else {
        if (previous && !stateCompatible(previous, pkg) && store.dataBytes(workspace, draftId))
          reject("state_conflict");
        if (hasPrivateState(pkg)) stateRevision = inspectPrivateState(pkg, actor.id, store).revision;
      }
      if (!prepare && stateRevision !== proposal.stateRevision) reject("state_conflict");
    }
    if (requiredReview && !stateReview) reject("consent_expired");
    if (stateReview !== requiredReview) reject("state_conflict");
    this.#ctx.repo.plugins.eraseRecord(workspace, kind, id);
    if (prepare) {
      const operationId = newId("pop");
      this.#ctx.repo.plugins.saveRecord(
        {
          workspace,
          owner: actor.id,
          kind: "operation",
          id: operationId,
          data: {
            ...proposal,
            retainedData: choice,
            stateRevision,
            stateReview,
            ...(systemBinding ? { systemBinding } : {}),
            approvalRef: diagnosticRef(workspace, cmd.commandId),
          },
        },
        true,
      );
      return { operationId };
    }
    if (choice === "discard") store.deleteData(workspace, draftId);
    pkg.subjects = previous
      ? [...previous.subjects]
      : expectedGeneration
        ? [actor.id]
        : [...new Set([owner, actor.id])];
    if (proposal.approvalRef) pkg.approvalRef = proposal.approvalRef;
    pkg.installation.generation = expectedGeneration + 1;
    if (previous?.installation.status === "disabled" || previous?.installation.status === "quarantined")
      pkg.installation.status = "disabled";
    if (swap) {
      this.#ctx.repo.afterCommit(swap.commit);
      const result = this.#catalog.save(pkg, expectedGeneration, cmd.commandId, "system-update");
      acceptTrustedUpdate(this.#ctx, actor, pkg, cmd.commandId);
      if (released) this.#runs.resumeServices(actor, workspace, draftId, cmd.commandId, released.resume);
      return result;
    }
    return this.#catalog.save(pkg, expectedGeneration, cmd.commandId, choice === "discard" ? "reset" : "update");
  }

  suspend(workspace: string) {
    this.#ctx.repo.afterCommit(() => this.#transfers.clear(workspace));
    this.#ctx.repo.afterCommit(() => this.#ctx.options.build.close?.(workspace));
    for (const record of this.#ctx.repo.plugins.records("draft", workspace)) {
      const draft = record.data as PluginDraft;
      if (!inProgress(draft)) continue;
      const next: PluginDraft = { ...draft, status: "cancelled" };
      delete next.buildId;
      this.#save(record.owner, next);
      this.#ctx.repo.afterCommit(() => {
        this.#queue.delete(draft.draftId);
        this.#building.get(draft.draftId)?.abort();
      });
    }
    for (const kind of ["proposal", "operation"] as const) {
      for (const row of this.#ctx.repo.plugins.records(kind, workspace))
        this.#ctx.repo.plugins.eraseRecord(workspace, kind, row.id);
    }
  }

  recover() {
    for (const record of this.#ctx.repo.plugins.pending("draft")) {
      const draft = record.data as PluginDraft;
      if (inProgress(draft)) {
        this.#ctx.repo.write(() =>
          this.#save(record.owner, {
            ...draft,
            status: "interrupted",
            diagnostic: { code: "interrupted", retry: "refresh" },
          }),
        );
      }
    }
  }

  activeResources() {
    return { building: this.#building.size, queued: this.#queue.size, imports: this.#transfers.pending };
  }

  close() {
    this.#closed = true;
    this.#transfers.clear();
    this.#queue.clear();
    for (const job of this.#building.values()) job.abort();
    this.#building.clear();
    this.#ctx.options.build.close?.();
  }
}
