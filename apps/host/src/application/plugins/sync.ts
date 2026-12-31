import {
  canSyncPlugin,
  type PluginCommand,
  type PluginSourceBundle,
  PluginSyncBinding,
  type PluginSyncItem,
  PluginSyncLink,
  type PluginSyncQuery,
  type PluginSyncReply,
  type PluginSyncReview,
  pluginSourceEntry,
  pluginSourceTitle,
  pluginSyncAction,
  pluginSyncFiles,
  verifyPluginBundle,
} from "@ramulus/core";
import { z } from "zod";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import { digestOf, sourceDigest } from "./build.ts";
import { type PluginActor, type PluginContext, pluginDevice, reject } from "./context.ts";
import type { PluginDrafts } from "./drafts.ts";

type Decision = Extract<PluginCommand, { type: "plugin.sync" }>;
type Pending = {
  review: PluginSyncReview;
  current: boolean;
  session: string;
  workspace: string;
  version: number;
  timer: ReturnType<typeof setTimeout>;
};
const operator = "local-operator";
const hostScope = "@host";
const hash = async (s: string) => digestOf(s);
// A tip restore remembers the common version without opting the draft into sync.
// The first confirmed sync replaces this record. Stop, deletion and unlink erase it.
const syncRecord = PluginSyncLink.extend({ restored: z.literal(true).optional() });

function singleName(bundle: PluginSourceBundle) {
  const paths = bundle.files.map((f) => f.path);
  return pluginSourceEntry(paths, true) ? undefined : paths[0]?.replace(/\.tsx?$/, "");
}

function entryId(bundle: PluginSourceBundle, draft: string) {
  const name = singleName(bundle);
  if (name) return name;
  const title = bundle.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return pluginSourceTitle(title) ? title : `plugin-${digestOf(draft).slice(0, 12)}`;
}

// Two copies of the same template can have identical entry names. Use a stable
// suffix so a retry after a lost reply can recognize an already uploaded copy.
function copyId(base: string, draft: string) {
  const suffix = digestOf(draft).slice(0, 10);
  const prefix = base.slice(0, 37).replace(/-$/, "");
  return `${pluginSourceTitle(prefix) ? prefix : "plugin"}-${suffix}`;
}

// Single-file digests cover the entry name. Compare the precise repository
// representation, retaining the original filename for writes back to this Host.
function atEntry(bundle: PluginSourceBundle, name: string | undefined, kind?: PluginSyncItem["remoteKind"]) {
  const file = bundle.files[0];
  const current = kind === "file" ? file?.path.replace(/\.tsx?$/, "") : singleName(bundle);
  if (!name || !current || current === name || !file) return bundle;
  const files = [{ ...file, path: name + file.path.slice(current.length) }];
  return { ...bundle, files, sourceDigest: sourceDigest(files) };
}

/** The selection lives on this Host. A comparison is short-lived and
 * contains the only bytes a later explicit confirmation can transfer. */
export class PersonalSync {
  readonly #ctx: PluginContext;
  readonly #drafts: PluginDrafts;
  readonly #stop = new AbortController();
  #pending: Pending | undefined;
  #active: AbortController | undefined;
  #version = 0;
  constructor(ctx: PluginContext, drafts: PluginDrafts) {
    this.#ctx = ctx;
    this.#drafts = drafts;
  }
  #clear() {
    clearTimeout(this.#pending?.timer);
    this.#pending = undefined;
    this.#version++;
  }
  suspend() {
    this.#clear();
    this.#active?.abort();
  }
  close() {
    this.#stop.abort();
    this.#clear();
  }
  #actor(id: string, workspace: string) {
    const actor = this.#ctx.actor(id, workspace, "approve");
    if (
      this.#ctx.safety(workspace).enabled ||
      !this.#ctx.options.personalGithub ||
      id !== operator ||
      actor.browserSession ||
      actor.delegation ||
      pluginDevice(actor) ||
      this.#stop.signal.aborted
    )
      reject("permission_denied");
    return actor;
  }
  #binding() {
    const row = this.#ctx.repo.plugins.record(hostScope, "sync", operator);
    if (!row) return null;
    if (row.owner !== operator) reject("permission_denied");
    return PluginSyncBinding.parse(row.data);
  }
  #bound(id: string) {
    const binding = this.#binding();
    if (!binding || binding.bindingId !== id) reject("scope_changed");
    return binding;
  }
  #records(workspace: string, binding: PluginSyncBinding) {
    return this.#ctx.repo.plugins
      .records("sync", workspace, `${binding.bindingId}/`)
      .filter((r) => r.owner === operator)
      .map((r) => syncRecord.parse(r.data));
  }
  #local(actor: PluginActor, workspace: string, draftId: string) {
    const row = this.#ctx.repo.plugins.record(workspace, "draft", draftId);
    if (row?.owner !== actor.id) reject("permission_denied");
    const draft = this.#drafts.read(actor, workspace, draftId);
    if (!canSyncPlugin(draft)) reject("permission_denied");
    return { revision: draft.revision, bundle: this.#drafts.exportSource(actor, workspace, draftId, draft.revision) };
  }
  #access(actor: PluginActor, workspace: string, version: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (
      this.#actor(actor.id, workspace).session !== actor.session ||
      this.#version !== version ||
      this.#ctx.safety(workspace).enabled
    )
      reject("scope_changed");
  }
  async query(id: string, workspace: string, query: PluginSyncQuery, outer: AbortSignal): Promise<PluginSyncReply> {
    const actor = this.#actor(id, workspace);
    if (query.type === "status") {
      const binding = this.#binding();
      const drafts = binding
        ? this.#ctx.repo.plugins
            .draftSummaries(workspace, operator, true)
            .map(({ draftId, title, revision }) => ({ draftId, title, revision }))
        : [];
      const links = binding ? this.#records(workspace, binding).filter((l) => !l.restored) : [];
      return { type: "status", binding, drafts, links };
    }
    if (this.#active) reject("busy");
    const active = new AbortController();
    const signal = AbortSignal.any([outer, this.#stop.signal, active.signal, AbortSignal.timeout(45000)]);
    const version = this.#version;
    const check = () => this.#access(actor, workspace, version, signal);
    check();
    this.#active = active;
    try {
      const open = this.#ctx.options.personalGithub ?? reject("unsupported_channel");
      const binding = query.type === "account" ? null : this.#bound(query.bindingId);
      const github = await open(signal);
      check();
      if (query.type === "account") {
        const result = await github.repositories(query.page ?? 1);
        await github.confirmCredential();
        check();
        return { type: "account", account: github.account, ...result };
      }
      if (!binding || binding.account.id !== github.account.id || binding.account.login !== github.account.login)
        reject("scope_changed");
      const selected =
        query.type === "browse"
          ? (query.commit ?? query.cursor?.tip)
          : query.type === "restore"
            ? query.commit
            : undefined;
      const reader = await github.open(binding.repository, selected);
      check();
      if (selected && reader.head !== selected) reject("scope_changed");
      if (query.type === "browse") {
        const page = await reader.history(query.cursor);
        await github.confirmCredential();
        check();
        return { type: "browse", entries: reader.entries, commit: reader.head, ...page };
      }
      const items: PluginSyncItem[] = [];
      let bytes = 0;
      const remote = async (slug: string) => {
        const value = await reader.read(slug);
        check();
        if (value) {
          await verifyPluginBundle(value.remote, hash);
          this.#ctx.options.verifySource?.(value.remote);
        }
        return value;
      };
      if (query.type === "restore") {
        const copy = await remote(query.id);
        if (!copy) reject("source_ref_invalid");
        items.push({ id: query.id, action: "copy", ...copy });
      } else {
        const records = this.#records(workspace, binding);
        const links = new Map(records.filter((link) => !link.restored).map((link) => [link.draftId, link]));
        const reserved = new Set(Array.from(links.values(), (link) => link.id));
        const entries = new Set(reader.entries);
        const selected = query.drafts.map((draftId) => {
          const { revision, bundle } = this.#local(actor, workspace, draftId);
          // A local rename between a lost upload and its retry must not
          // change the copy's remote name or give it the original's base.
          const base = records.find((r) => r.draftId === draftId)?.id ?? entryId(bundle, draftId);
          return { draftId, revision, bundle, base, alternate: copyId(base, draftId) };
        });
        // An earlier batch may have reached GitHub without a local receipt.
        // Find its copies before a smaller retry can reclaim the original.
        const copies = new Map<string, string>();
        for (const { draftId, alternate } of selected) {
          if (links.has(draftId) || !entries.has(alternate) || reserved.has(alternate)) continue;
          copies.set(draftId, alternate);
          reserved.add(alternate);
        }
        // An explicitly selected tip restore already has a common version.
        // Reserve its path before naming new copies, regardless of selection order.
        for (const link of records) {
          if (
            !link.restored ||
            !query.drafts.includes(link.draftId) ||
            copies.has(link.draftId) ||
            reserved.has(link.id)
          )
            continue;
          links.set(link.draftId, link);
          reserved.add(link.id);
        }
        for (const { draftId, revision, bundle, base, alternate } of selected) {
          const link = links.get(draftId);
          const assigned = link?.id ?? copies.get(draftId);
          const slug = assigned ?? (reserved.has(base) ? alternate : base);
          if (!assigned && reserved.has(slug)) reject("draft_conflict");
          reserved.add(slug);
          const local = atEntry(bundle, slug);
          const value = await remote(slug);
          const action = pluginSyncAction(local.sourceDigest, value?.remote.sourceDigest, link?.digest);
          const item = { id: slug, draftId, revision, local, ...value, action };
          bytes += Buffer.byteLength(JSON.stringify(item));
          if (bytes > 12 * 1024 * 1024) reject("quota_exceeded");
          items.push(item);
        }
      }
      for (const item of items) {
        pluginSyncFiles(item, "remote");
        pluginSyncFiles(item, "local");
      }
      await github.confirmCredential();
      check();
      const review: PluginSyncReview = {
        type: "review",
        bindingId: binding.bindingId,
        items,
        commit: reader.head,
        handle: newId("psy"),
        expiresAt: this.#ctx.now() + 120000,
      };
      this.#clear();
      const timer = setTimeout(() => this.#clear(), 120000);
      timer.unref();
      this.#pending = {
        workspace,
        version: this.#version,
        session: actor.session,
        review,
        current: reader.current,
        timer,
      };
      return review;
    } catch (error) {
      if (active.signal.aborted) reject("scope_changed");
      if (error instanceof CommandError) throw error;
      reject("source_ref_invalid");
    } finally {
      this.#active = undefined;
    }
  }
  #validate(actor: PluginActor, workspace: string, handle: string) {
    const p = this.#pending;
    if (
      !p ||
      p.workspace !== workspace ||
      p.session !== actor.session ||
      p.version !== this.#version ||
      p.review.handle !== handle ||
      p.review.expiresAt <= this.#ctx.now() ||
      p.review.expiresAt > this.#ctx.now() + 120000
    )
      reject("consent_expired");
    const originals = new Map<string, PluginSourceBundle>();
    for (const item of p.review.items) {
      if (item.action === "conflict" || item.action === "removed") reject("draft_conflict");
      if (!item.draftId) continue;
      const { revision, bundle } = this.#local(actor, workspace, item.draftId);
      if (revision !== item.revision || atEntry(bundle, item.id).sourceDigest !== item.local?.sourceDigest)
        reject("draft_conflict");
      originals.set(item.draftId, bundle);
    }
    return { review: p.review, current: p.current, originals };
  }
  /** Called after admission has durably reserved this command ID. A lost
   * response can be checked by comparing again without replaying a write. */
  async apply(id: string, cmd: Decision): Promise<Record<string, string>> {
    const { decision, workspaceId: workspace, commandId } = cmd;
    const ctx = this.#ctx;
    const actor = this.#actor(id, workspace);
    const store = ctx.repo.plugins;
    if (decision.type === "disconnect" || decision.type === "stop") {
      const { bindingId } = this.#bound(decision.bindingId);
      this.suspend();
      ctx.repo.write(() => {
        if (decision.type === "stop") store.eraseRecord(workspace, "sync", `${bindingId}/${decision.draftId}`);
        else {
          store.eraseRecord(hostScope, "sync", operator);
          for (const row of store.records("sync", undefined, `${bindingId}/`))
            store.eraseRecord(row.workspace, "sync", row.id);
        }
      });
      return { bindingId };
    }
    if (this.#active) reject("busy");
    const active = new AbortController();
    const version = this.#version;
    const signal = AbortSignal.any([this.#stop.signal, active.signal, AbortSignal.timeout(45000)]);
    const check = () => this.#access(actor, workspace, version, signal);
    check();
    let sent = false;
    this.#active = active;
    try {
      const open = ctx.options.personalGithub ?? reject("unsupported_channel");
      if (decision.type !== "apply" && this.#binding()) reject("scope_changed");
      const binding = decision.type === "apply" ? this.#bound(decision.bindingId) : null;
      const account = decision.type === "apply" ? binding?.account : decision.account;
      const pending = decision.type === "apply" ? this.#validate(actor, workspace, decision.handle) : null;
      const review = pending?.review;
      if (review && review.bindingId !== binding?.bindingId) reject("scope_changed");
      const github = await open(signal);
      check();
      if (!account || account.id !== github.account.id || account.login !== github.account.login)
        reject("scope_changed");
      if (decision.type !== "apply") {
        const repository =
          decision.type === "bind"
            ? decision.repository
            : await github.create(() => {
                check();
                sent = true;
              });
        await github.open(repository);
        await github.confirmCredential();
        check();
        const data = PluginSyncBinding.parse({ account, repository, bindingId: newId("psr") });
        ctx.repo.write(() =>
          store.saveRecord({ workspace: hostScope, owner: actor.id, kind: "sync", id: operator, data }, true),
        );
        this.#clear();
        return { bindingId: data.bindingId };
      }
      if (!review || !binding) reject("consent_expired");
      const validate = () => {
        check();
        this.#bound(binding.bindingId);
        this.#validate(actor, workspace, decision.handle);
      };
      const isCopy = review.items[0]?.action === "copy";
      const reader = await github.open(binding.repository, isCopy ? review.commit : undefined);
      validate();
      if (reader.head !== review.commit) reject("draft_conflict");
      const push = review.items.some((item) => item.action === "push");
      const commit = push
        ? await github.commit(binding.repository, reader.head, review.items, () => {
            validate();
            sent = true;
          })
        : reader.head;
      await github.confirmCredential();
      validate();
      const result: Record<string, string> = { commit };
      ctx.repo.write(() => {
        for (const item of review.items) {
          let draftId = item.draftId;
          if (item.action === "copy" || item.action === "pull") {
            const original = item.draftId ? pending?.originals.get(item.draftId) : undefined;
            const remote = atEntry(
              item.remote ?? reject("source_ref_invalid"),
              original && singleName(original),
              item.remoteKind,
            );
            const replace =
              item.draftId && original && item.revision
                ? {
                    draftId: item.draftId,
                    revision: item.revision,
                    sourceDigest: original.sourceDigest,
                    hostId: ctx.options.hostId,
                    dataEpoch: ctx.options.dataEpoch,
                  }
                : undefined;
            const saved = this.#drafts.importVerified(
              actor,
              { workspaceId: workspace, commandId, ...(replace ? { replace } : {}) },
              remote,
              { provenance: { kind: "sync", sourceDigest: remote.sourceDigest } },
            );
            if (item.action === "copy") {
              result.draftId = saved.draftId;
              if (!pending?.current || !reader.current) continue;
              draftId = saved.draftId;
            }
          }
          const digest = (item.action === "push" ? item.local : item.remote)?.sourceDigest;
          const link = syncRecord.parse({
            id: item.id,
            draftId,
            digest,
            commit,
            at: ctx.now(),
            ...(item.action === "copy" ? { restored: true } : {}),
          });
          store.saveRecord({
            workspace,
            owner: actor.id,
            kind: "sync",
            id: `${binding.bindingId}/${link.draftId}`,
            data: link,
          });
        }
      });
      this.#clear();
      return result;
    } catch (error) {
      if (sent) {
        this.#clear();
        reject("outcome_unknown");
      }
      if (active.signal.aborted) reject("scope_changed");
      if (error instanceof CommandError) throw error;
      reject("source_ref_invalid");
    } finally {
      this.#active = undefined;
    }
  }
}
