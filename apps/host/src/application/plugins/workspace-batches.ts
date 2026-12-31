import type { PluginWorkspaceChange, PluginWorkspaceOperation } from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import { digestOf } from "./build.ts";
import { type PluginContext, reject } from "./context.ts";
import type { SelectedFile } from "./scripts.ts";

const digest = (value: unknown) => digestOf(JSON.stringify(value));
const textVersion = (text: string) => `sha256:${digestOf(text).slice(0, 24)}`;
type Entry = { text?: string; version?: string; fresh?: boolean };
export type WorkspaceBatch = Awaited<ReturnType<PluginWorkspaceBatches["prepare"]>>;

/** Only the run owns a plan. Rehearse the operations in order, then repeat
 * admission on the live tree before the first write. No durable path handles. */
export class PluginWorkspaceBatches {
  readonly #ctx: PluginContext;
  constructor(ctx: PluginContext) {
    this.#ctx = ctx;
  }

  #files() {
    const files = this.#ctx.options.fileOps;
    if (!files) reject("unsupported_channel");
    return files;
  }

  async #root(workspace: string, rootPath: string) {
    const files = this.#files();
    const current = this.#ctx.options.workspaceRoot?.(workspace);
    if (!current) reject("unsupported_channel");
    const { root, abs, rel } = await files.resolveWorkspaceDirectory(current, rootPath);
    const identity = await files.lstat(abs);
    if (rel !== rootPath || !identity?.isDirectory()) reject("scope_changed");
    return { abs, rootDigest: digest([root, abs, identity.dev, identity.ino]) };
  }

  async prepare(
    workspace: string,
    rootPath: string,
    operations: readonly PluginWorkspaceOperation[],
    selected: readonly SelectedFile[],
    check: () => void,
    signal?: AbortSignal,
  ) {
    try {
      check();
      const files = this.#files();
      const { abs, rootDigest } = await this.#root(workspace, rootPath);
      const entries = new Map<string, Entry | null>();
      const changes: PluginWorkspaceChange[] = [];
      let size = 0;
      const add = (change: PluginWorkspaceChange) => {
        size += Buffer.byteLength(change.before ?? "") + Buffer.byteLength(change.after ?? "");
        if (size > 2 * 1024 * 1024) reject("quota_exceeded");
        changes.push(change);
      };
      const target = async (path: string) => {
        const parent = path.split("/");
        parent.pop();
        for (let i = 1; i <= parent.length; ++i) {
          const key = parent.slice(0, i).join("/");
          if (entries.has(key) && entries.get(key)?.text !== undefined) reject("scope_changed");
          if (entries.get(key) === null) reject("scope_changed");
        }
        const entry = await files.resolveMutationTarget(abs, path);
        if (entry.root !== abs || entry.rel !== path) reject("scope_changed");
        return entry.abs;
      };
      const vacant = async (path: string) => {
        const dest = await target(path);
        if (entries.has(path) || (await files.lstat(dest))) reject("scope_changed");
        const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
        if (parent && !entries.has(parent)) await files.resolveWorkspaceDirectory(abs, parent);
      };
      const inspect = async (path: string, expected?: string): Promise<Entry> => {
        const prior = entries.get(path);
        if (prior === null) reject("scope_changed");
        if (prior) {
          if ((!prior.fresh || expected !== undefined) && prior.version !== expected) reject("scope_changed");
          return prior;
        }
        if (!expected) reject("scope_changed");
        const full = await target(path);
        const stat = await files.lstat(full);
        if (!stat || stat.isSymbolicLink()) reject("scope_changed");
        if (stat.isDirectory()) {
          const version = `stat:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
          if (expected !== version || (await files.readDirectory(full)).length) reject("scope_changed");
          return { version };
        }
        if (!stat.isFile()) reject("scope_changed");
        const { text, truncated, version } = await files.readText(abs, path);
        if (text === null || truncated || textVersion(text) !== version) reject("scope_changed");
        // A staged file version binds the Git snapshot and disk identity, not
        // just the bytes. Never translate it to a different path or directory.
        if (expected !== version) {
          const relative = rootPath ? `${rootPath}/${path}` : path;
          if (!selected.some((file) => file.path === relative && file.version === expected && file.text === text))
            reject("scope_changed");
        }
        return { text, version };
      };
      for (const op of operations) {
        check();
        if (op.type === "create") {
          await vacant(op.path);
          entries.set(
            op.path,
            op.text === undefined ? { fresh: true } : { text: op.text, version: textVersion(op.text), fresh: true },
          );
          add({ type: op.type, path: op.path, ...(op.text !== undefined ? { after: op.text } : {}) });
          continue;
        }
        const path = op.type === "rename" ? op.from : op.path;
        const source = await inspect(path, op.expectedVersion);
        if (source.text === undefined && [...entries].some(([key, entry]) => entry && key.startsWith(`${path}/`)))
          reject("scope_changed");
        const before = { path, ...(source.version ? { beforeVersion: source.version } : {}) };
        if (op.type === "rename") {
          if (op.to.startsWith(`${path}/`)) reject("scope_changed");
          await vacant(op.to);
          entries.set(path, null);
          entries.set(op.to, source);
          add({ ...before, type: op.type, from: path, to: op.to });
        } else if (op.type === "delete") {
          entries.set(path, null);
          add({ ...before, type: op.type, ...(source.text !== undefined ? { before: source.text } : {}) });
        } else {
          if (source.text === undefined) reject("scope_changed");
          entries.set(path, { text: op.text, version: textVersion(op.text), fresh: source.fresh === true });
          add({ ...before, type: op.type, before: source.text, after: op.text });
        }
      }
      const snapshot = await files.readWorkspaceTree(abs, {
        maxFiles: 5000,
        maxDepth: 10,
        ...(signal ? { signal } : {}),
      });
      check();
      return { workspace, rootPath, rootDigest, treeDigest: digest(snapshot.etag), changes };
    } catch (error) {
      if (error instanceof CommandError) throw error;
      signal?.throwIfAborted();
      reject("scope_changed");
    }
  }

  async apply(
    plan: WorkspaceBatch,
    operations: readonly PluginWorkspaceOperation[],
    selected: readonly SelectedFile[],
    check: () => void,
    signal?: AbortSignal,
  ) {
    const current = await this.prepare(plan.workspace, plan.rootPath, operations, selected, check, signal);
    if (digest(current) !== digest(plan)) reject("scope_changed");
    let applied = 0;
    try {
      for (const change of current.changes) {
        const root = await this.#root(plan.workspace, plan.rootPath);
        if (root.rootDigest !== plan.rootDigest) reject("scope_changed");
        check();
        await this.#files().applyWorkspaceChange(root.abs, change, check);
        applied++;
      }
    } catch (error) {
      // A partial write is never retried or reported as a clean rejection.
      if (applied) reject("outcome_unknown");
      if (error instanceof CommandError) throw error;
      if (
        error instanceof Error &&
        "code" in error &&
        ["file_conflict", "ENOENT", "EEXIST", "ENOTEMPTY"].includes(String(error.code))
      )
        reject("scope_changed");
      reject("outcome_unknown");
    }
  }
}
