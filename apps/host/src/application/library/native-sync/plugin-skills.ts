import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getNativeSyncSpec } from "@ramulus/agents";
import type { NativeSyncProblem } from "@ramulus/core";
import type { CommandStore, NativeAppliedRecord } from "../../ports.ts";
import { containedPluginPath, PluginFiles, pluginTree, resourceDigest } from "../plugin-files.ts";
import type { SkillStoreService } from "../skill-store.ts";
import { nativeSkillLink as linkTarget, retireNativeSkillLink, writeNativeSkill } from "./skill-swap.ts";

const refresh = { workspace: "@native", kind: "nativeDeferred", id: "refresh", owner: "native" } as const;

interface SkillTarget {
  affectedExecutors?: string[];
  executor: string;
  entryId: string;
  revision: number;
  name: string;
  path: string;
  delivery: "link" | "copy";
  now: number;
  workspaceId?: string;
  root?: string;
  mirror?: boolean;
  routed?: boolean;
  problems: NativeSyncProblem[];
}

/** A package release and a write into an agent home have independent lifetimes.
 * Each workspace mirror needs its own receipt, including the previous link target. */
export class NativePluginSkills {
  readonly #repo: CommandStore;
  readonly #skills: SkillStoreService;
  readonly #files: PluginFiles;
  readonly #library: string;
  readonly #waiting = new Map<string, Set<string>>();
  #marked = false;
  constructor(repo: CommandStore, skills: SkillStoreService) {
    this.#repo = repo;
    this.#skills = skills;
    this.#files = new PluginFiles(skills);
    this.#library = dirname(skills.rootDir);
  }

  // A durable wake-up carries no path, grant or draft. Always recompute the
  // desired revision and re-check ownership after a turn finishes or Host restarts.
  recover() {
    this.#marked = !!this.#repo.plugins.record(refresh.workspace, refresh.kind, refresh.id);
    return this.#marked;
  }

  // A scan can fail before it visits every target. Retire each wait only
  // when its target is settled, withdrawn or superseded by a fresh wait.
  finishSync() {
    if (!this.#marked || this.#waiting.size) return;
    this.#repo.write(() => this.#repo.plugins.eraseRecord(refresh.workspace, refresh.kind, refresh.id));
    this.#marked = false;
  }

  waiting(id: string) {
    return this.#waiting.has(id);
  }

  releaseTurn(turnId: string) {
    let ready = false;
    for (const [id, turns] of this.#waiting) {
      if (turns.delete(turnId) && !turns.size) {
        this.#waiting.delete(id);
        ready = true;
      }
    }
    return ready;
  }

  #defer(target: SkillTarget, id: string) {
    const turns = new Set<string>();
    for (const turn of this.#repo.runningTurns()) {
      const agent = this.#repo.agent(turn.agentId);
      const executor = turn.executor ?? agent?.executor;
      if (!executor) continue;
      if (target.executor === "shared-agents") {
        const spec = getNativeSyncSpec(executor);
        if (!(target.workspaceId ? spec?.project?.readsSharedProjectSkills : spec?.readsSharedSkillsDir)) continue;
      } else if (target.executor !== executor) continue;
      // A linked worktree can itself be registered as a separate workspace.
      if (target.workspaceId && agent?.workspaceId !== target.workspaceId) {
        const workspace = agent && this.#repo.workspace(agent.workspaceId);
        if (!workspace || !target.root || resolve(workspace.path) !== resolve(target.root)) continue;
      }
      turns.add(turn.id);
    }
    if (!turns.size) return false;
    if (!this.#marked) {
      this.#repo.write(() => this.#repo.plugins.saveRecord({ ...refresh, data: {} }));
      this.#marked = true;
    }
    this.#waiting.set(id, turns);
    return true;
  }

  #matches(path: string, record: NativeAppliedRecord) {
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return false;
      if (stat.isSymbolicLink()) {
        const target = linkTarget(path);
        if (record.meta?.delivery === "copy") return false;
        if (!record.meta?.link) {
          // Prior releases did not store the link target. Recognize only
          // this Skill's own live directory, never a sibling under the store.
          return target === resolve(this.#skills.skillDirPath(record.entryKey));
        }
        if (target !== record.meta.link) return false;
        if (!record.meta.pluginDigest) return true;
        const safe = containedPluginPath(this.#library, target);
        return !lstatSync(safe, { throwIfNoEntry: false }) || pluginTree(safe) === record.meta.pluginDigest;
      }
      if (!stat.isDirectory() || record.meta?.delivery === "link") return false;
      const expected = record.meta?.pluginDigest;
      if (expected) return pluginTree(path) === expected;
      // Upgrade the pre-receipt format only from an intact, positively
      // identified copy of the recorded version. Never infer ownership from a path.
      if (!record.entryId) return false;
      const entry = this.#repo.libraryEntry(record.entryId);
      if (!entry?.pluginBundle) return false;
      const digest = this.#repo.plugins.skillProjection(
        record.entryId,
        Number(record.meta?.revision ?? entry.revision),
      );
      return !!digest && pluginTree(path) === digest;
    } catch {
      return false;
    }
  }

  /** An old router tracked all Skills as one directory. Its hash omitted links
   * and empty directories. Match the known revision or the precise live target. */
  legacyRouterTarget(entryId: string, name: string, path: string) {
    if (!lstatSync(path).isSymbolicLink()) return this.#repo.plugins.hasSkillDigest(entryId, pluginTree(path));
    const target = linkTarget(path);
    if (target === resolve(this.#skills.skillDirPath(name))) return true;
    const digest = basename(dirname(target));
    return (
      this.#repo.plugins.hasSkillDigest(entryId, digest) &&
      target === join(this.#library, "canonical-skills", digest, name)
    );
  }

  #projectionRoot(id: string) {
    return join(this.#library, "canonical-skills", "native", resourceDigest(id));
  }

  /** Never delete an unknown tree, including a legacy project copy for
   * which the old path-based hash is not proof of ownership. */
  withdraw(record: NativeAppliedRecord) {
    this.#waiting.delete(record.id);
    if (this.#matches(record.path, record)) {
      if (lstatSync(record.path).isSymbolicLink()) unlinkSync(record.path);
      else rmSync(record.path, { recursive: true });
      retireNativeSkillLink(this.#library, record);
    }
    this.#repo.deleteNativeApplied(record.id);
  }

  deliver(target: SkillTarget, previous: NativeAppliedRecord | undefined) {
    const { executor, entryId, revision, name, path, delivery, now, workspaceId, mirror, problems } = target;
    const key = workspaceId ? `ws:${workspaceId}:${executor}` : executor;
    const suffix = mirror ? `:${resourceDigest(path)}` : "";
    const entryKey = target.routed ? `routed:${name}` : name;
    const id = `${key}:skill:${entryKey}${suffix}`;
    const problem = (code: NativeSyncProblem["code"], unavailableRevision?: number) =>
      problems.push({
        id: workspaceId ? id : `skill:${executor}:${entryKey}`,
        executor,
        entryId,
        name,
        path,
        ...(workspaceId ? { workspaceId } : {}),
        ...(target.affectedExecutors ? { affectedExecutors: target.affectedExecutors } : {}),
        ...(unavailableRevision ? { unavailableRevision } : {}),
        pluginSkill: true,
        kind: "skill",
        code,
        detectedAt: now,
        message: unavailableRevision
          ? "Cannot verify files for the pinned Skill revision. Choose another revision or unpin it."
          : code === "io_error"
            ? "Plugin Skill delivery failed. Retry sync."
            : "Local Skill files were preserved.",
      });
    try {
      if (target.root) containedPluginPath(target.root, dirname(path));
      const present = lstatSync(path, { throwIfNoEntry: false });
      const prev = previous?.path === path && previous.entryId === entryId ? previous : undefined;
      if (present && (!prev || !this.#matches(path, prev))) {
        this.#waiting.delete(id);
        problem(prev ? "user_modified" : "user_owned_clash");
        return;
      }
      const digest = this.#repo.plugins.skillProjection(entryId, revision);
      if (!digest) {
        this.#waiting.delete(id);
        const current = this.#repo.libraryEntry(entryId)?.revision;
        problem("io_error", current !== revision && revision > 0 ? revision : undefined);
        return;
      }
      // Never defer withdrawal, a first write or a local conflict. Only a
      // verified existing file can still be in use by this Host's native turns.
      if (
        present &&
        prev &&
        prev.meta?.pluginDigest !== digest &&
        (!present.isSymbolicLink() || lstatSync(linkTarget(path), { throwIfNoEntry: false })) &&
        this.#defer(target, id)
      ) {
        return { revision: Number(prev.meta?.revision) };
      }
      const stable =
        present &&
        prev?.meta?.pluginDigest === digest &&
        prev.meta.requested === delivery &&
        (!present.isSymbolicLink() || lstatSync(linkTarget(path), { throwIfNoEntry: false }));
      const receipt = (link: string | null): NativeAppliedRecord => ({
        id,
        executor: key,
        entryKey,
        entryId,
        path,
        kind: "skill",
        hash: digest,
        syncedAt: now,
        meta: {
          delivery: link ? "link" : "copy",
          requested: delivery,
          pluginDigest: digest,
          revision: String(revision),
          ...(link ? { link } : {}),
          ...(mirror ? { mirrorFile: path } : {}),
          ...(target.routed ? { router: "member" } : {}),
        },
      });
      if (stable) {
        this.#repo.saveNativeApplied(receipt(present.isSymbolicLink() ? linkTarget(path) : null));
      } else {
        mkdirSync(dirname(path), { recursive: true });
        writeNativeSkill(
          this.#repo,
          path,
          present && prev ? (backup) => this.#matches(backup, prev) : undefined,
          (candidate) => {
            let linked = false;
            if (delivery === "link") {
              // A write through one agent's symlink must not mutate the
              // package, the Library copy, or any other target.
              const projection = containedPluginPath(this.#library, join(this.#projectionRoot(id), randomUUID(), name));
              this.#files.copyRevision(name, digest, projection);
              try {
                symlinkSync(projection, candidate, process.platform === "win32" ? "junction" : "dir");
                linked = true;
              } catch {
                // Windows without symlink privileges uses a verified copy.
                if (pluginTree(projection) === digest) {
                  rmSync(projection, { recursive: true });
                  rmdirSync(dirname(projection));
                }
              }
            }
            if (!linked) this.#files.copyRevision(name, digest, candidate);
            return receipt(linked ? linkTarget(candidate) : null);
          },
          this.#library,
          prev,
        );
      }
      this.#waiting.delete(id);
      return { revision };
    } catch {
      problem("io_error");
    }
  }
}
