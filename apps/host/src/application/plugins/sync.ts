import {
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
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import { digestOf } from "./build.ts";
import { type PluginActor, type PluginContext, pluginDevice, reject } from "./context.ts";
import type { PluginDrafts } from "./drafts.ts";

type Decision = Extract<PluginCommand, { type: "plugin.sync" }>;
type Pending = {
  review: PluginSyncReview;
  session: string;
  workspace: string;
  version: number;
  timer: ReturnType<typeof setTimeout>;
};
const operator = "local-operator";
const hostScope = "@host";
const hash = async (s: string) => digestOf(s);

function entryId(bundle: PluginSourceBundle, draft: string) {
  const paths = bundle.files.map((f) => f.path);
  if (!pluginSourceEntry(paths, true)) return paths[0]?.replace(/\.tsx?$/, "") ?? reject("invalid_source");
  const title = bundle.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return pluginSourceTitle(title) ? title : `plugin-${digestOf(draft).slice(0, 12)}`;
}

/** The selection lives on this Host. A comparison is short-lived and
 * contains the only bytes a later explicit confirmation can transfer. */
export class PersonalSync {
  readonly #ctx: PluginContext;
  readonly #drafts: PluginDrafts;
  readonly #stop = new AbortController();
  #pending: Pending | undefined;
  #busy = false;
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
  #links(workspace: string, binding: PluginSyncBinding) {
    return this.#ctx.repo.plugins
      .records("sync", workspace, `${binding.bindingId}/`)
      .filter((r) => r.owner === operator)
      .map((r) => PluginSyncLink.parse(r.data));
  }
  #local(actor: PluginActor, workspace: string, draftId: string) {
    const row = this.#ctx.repo.plugins.record(workspace, "draft", draftId);
    if (row?.owner !== actor.id) reject("permission_denied");
    const draft = this.#drafts.read(actor, workspace, draftId);
    if (!draft.revision || draft.sourceOrigin?.kind === "directory") reject("permission_denied");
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
      return { type: "status", binding, drafts, links: binding ? this.#links(workspace, binding) : [] };
    }
    if (this.#busy) reject("busy");
    const signal = AbortSignal.any([outer, this.#stop.signal, AbortSignal.timeout(45000)]);
    const version = this.#version;
    const check = () => this.#access(actor, workspace, version, signal);
    check();
    this.#busy = true;
    try {
      const open = this.#ctx.options.personalGithub ?? reject("unsupported_channel");
      const binding = query.type === "account" ? null : this.#bound(query.bindingId);
      const github = await open(signal);
      check();
      if (query.type === "account") {
        const result = await github.repositories(query.page ?? 1);
        check();
        return { type: "account", account: github.account, ...result };
      }
      if (!binding || binding.account.id !== github.account.id || binding.account.login !== github.account.login)
        reject("scope_changed");
      const reader = await github.open(binding.repository, "commit" in query ? query.commit : undefined);
      check();
      if (query.type === "browse") {
        const history = await reader.history();
        check();
        return { type: "browse", entries: reader.entries, commit: reader.head, history };
      }
      const links = this.#links(workspace, binding);
      const items: PluginSyncItem[] = [];
      let bytes = 0;
      const remote = async (slug: string) => {
        const value = await reader.read(slug);
        check();
        if (value) {
          await verifyPluginBundle(value, hash);
          this.#ctx.options.verifySource?.(value);
          pluginSyncFiles(slug, value);
        }
        return value;
      };
      if (query.type === "restore") {
        const copy = await remote(query.id);
        if (!copy || query.commit !== reader.head) reject("source_ref_invalid");
        items.push({ id: query.id, action: "copy", remote: copy });
      } else {
        for (const draftId of query.drafts) {
          const { revision, bundle: local } = this.#local(actor, workspace, draftId);
          const link = links.find((l) => l.draftId === draftId);
          const slug = link?.id ?? entryId(local, draftId);
          pluginSyncFiles(slug, local);
          if (items.some((i) => i.id === slug) || links.some((l) => l.id === slug && l.draftId !== draftId))
            reject("draft_conflict");
          const value = await remote(slug);
          const action = pluginSyncAction(local.sourceDigest, value?.sourceDigest, link?.digest);
          const item = { id: slug, draftId, revision, local, ...(value ? { remote: value } : {}), action };
          bytes += Buffer.byteLength(JSON.stringify(item));
          if (bytes > 12 * 1024 * 1024) reject("quota_exceeded");
          items.push(item);
        }
      }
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
      this.#pending = { workspace, version: this.#version, session: actor.session, review, timer };
      return review;
    } catch (error) {
      if (error instanceof CommandError) throw error;
      reject("source_ref_invalid");
    } finally {
      this.#busy = false;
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
    for (const item of p.review.items) {
      if (item.action === "conflict" || item.action === "removed") reject("draft_conflict");
      if (!item.draftId) continue;
      const { revision, bundle } = this.#local(actor, workspace, item.draftId);
      if (revision !== item.revision || bundle.sourceDigest !== item.local?.sourceDigest) reject("draft_conflict");
    }
    return p.review;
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
      this.#clear();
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
    if (this.#busy) reject("busy");
    const version = this.#version;
    const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(45000)]);
    const check = () => this.#access(actor, workspace, version, signal);
    check();
    let sent = false;
    this.#busy = true;
    try {
      const open = ctx.options.personalGithub ?? reject("unsupported_channel");
      if (decision.type !== "apply" && this.#binding()) reject("scope_changed");
      const binding = decision.type === "apply" ? this.#bound(decision.bindingId) : null;
      const account = decision.type === "apply" ? binding?.account : decision.account;
      const review = decision.type === "apply" ? this.#validate(actor, workspace, decision.handle) : null;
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
      validate();
      const result: Record<string, string> = { commit };
      ctx.repo.write(() => {
        for (const item of review.items) {
          if (item.action === "copy" || item.action === "pull") {
            const remote = item.remote ?? reject("source_ref_invalid");
            const replace =
              item.draftId && item.local && item.revision
                ? {
                    draftId: item.draftId,
                    revision: item.revision,
                    sourceDigest: item.local.sourceDigest,
                    hostId: ctx.options.hostId,
                    dataEpoch: ctx.options.dataEpoch,
                  }
                : undefined;
            const saved = this.#drafts.importVerified(
              actor,
              { workspaceId: workspace, commandId, ...(replace ? { replace } : {}) },
              remote,
            );
            if (item.action === "copy") {
              result.draftId = saved.draftId;
              continue;
            }
          }
          const digest = (item.action === "push" ? item.local : item.remote)?.sourceDigest;
          const link = PluginSyncLink.parse({ id: item.id, draftId: item.draftId, digest, commit, at: ctx.now() });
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
      if (error instanceof CommandError) throw error;
      reject("source_ref_invalid");
    } finally {
      this.#busy = false;
    }
  }
}
