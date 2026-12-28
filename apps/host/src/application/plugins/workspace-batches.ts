import { createHash } from "node:crypto";
import {
  PluginWorkspaceBatchRequest,
  type PluginWorkspaceChange,
  type PluginWorkspaceOperation,
  PluginWorkspacePreview,
  type PluginWorkspaceRoot,
  PluginWorkspaceRootRequest,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { digestOf } from "./build.ts";
import { type PluginActor, type PluginContext, reject, requirePluginCapability } from "./context.ts";

const ROOT_TTL = 5 * 60_000;
const PLAN_TTL = 2 * 60_000;

type RootRecord = PluginWorkspaceRoot & {
  actorId: string;
  session: string;
  workspaceRoot: string;
  selectedRoot: string;
  rootDev: number;
  rootIno: number;
};

type PendingPlan = {
  root: RootRecord;
  requestDigest: string;
  operations: readonly PluginWorkspaceOperation[];
  expiresAt: number;
  consumed: boolean;
};

function stableDigest(value: unknown) {
  return digestOf(JSON.stringify(value));
}

function bytes(text: string) {
  return Buffer.byteLength(text, "utf8");
}

function textVersion(text: string) {
  return `sha256:${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;
}

function sameOperations(a: readonly PluginWorkspaceOperation[], b: readonly PluginWorkspaceOperation[]) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Host-owned directory selection and batch write boundary. It intentionally
 * keeps handles in memory. A restart invalidates them and forces a new human
 * selection, which prevents stale paths from becoming ambient authority. */
export class PluginWorkspaceBatches {
  readonly #ctx: PluginContext;
  readonly #roots = new Map<string, RootRecord>();
  readonly #plans = new Map<string, PendingPlan>();

  constructor(ctx: PluginContext) {
    this.#ctx = ctx;
  }

  close() {
    this.#roots.clear();
    this.#plans.clear();
  }

  #sweep(now: number) {
    for (const [handle, root] of this.#roots) if (root.expiresAt <= now) this.#roots.delete(handle);
    for (const [digest, plan] of this.#plans) {
      if (plan.consumed || plan.expiresAt <= now) this.#plans.delete(digest);
    }
  }

  #allowed(actor: PluginActor) {
    if (actor.readOnly || actor.kind !== "operator") reject("permission_denied");
    requirePluginCapability(actor, "workspace.files.write");
  }

  async #root(actor: PluginActor, workspace: string, request: PluginWorkspaceRootRequest) {
    this.#sweep(this.#ctx.now());
    this.#allowed(actor);
    const files = this.#files();
    const workspaceRoot = this.#ctx.options.workspaceRoot?.(workspace);
    if (!workspaceRoot) reject("unsupported_channel");
    const selected = await files.resolveWorkspaceDirectory(workspaceRoot, request.rootPath).catch((error) => {
      this.#fileError(error);
    });
    const identity = await files.stat(selected.abs).catch(() => null);
    if (!identity) reject("scope_changed");
    const now = this.#ctx.now();
    const rootDigest = stableDigest([selected.root, selected.abs, identity.dev, identity.ino]);
    const snapshot = await files.readWorkspaceTree(selected.abs, { maxFiles: 5000, maxDepth: 10 });
    const handle = newId("pws");
    const record: RootRecord = {
      handle,
      workspaceId: workspace,
      rootPath: selected.rel,
      rootDigest,
      treeDigest: stableDigest(snapshot.etag),
      expiresAt: now + ROOT_TTL,
      actorId: actor.id,
      session: actor.session,
      workspaceRoot: selected.root,
      selectedRoot: selected.abs,
      rootDev: Number(identity.dev),
      rootIno: Number(identity.ino),
    };
    this.#roots.set(handle, record);
    return this.#publicRoot(record);
  }

  open(actor: PluginActor, workspace: string, request: PluginWorkspaceRootRequest) {
    return this.#root(actor, workspace, PluginWorkspaceRootRequest.parse({ rootPath: request.rootPath }));
  }

  async preview(actor: PluginActor, workspace: string, request: PluginWorkspaceBatchRequest) {
    this.#sweep(this.#ctx.now());
    const parsed = PluginWorkspaceBatchRequest.parse({ handle: request.handle, operations: request.operations });
    const root = this.#authorizeRoot(actor, workspace, parsed.handle);
    const prepared = await this.#prepare(root, parsed.operations);
    const now = this.#ctx.now();
    const expiresAt = Math.min(root.expiresAt, now + PLAN_TTL);
    const requestDigest = stableDigest([root.rootDigest, parsed.operations]);
    const plan: PendingPlan = {
      root,
      requestDigest,
      operations: parsed.operations,
      expiresAt,
      consumed: false,
    };
    this.#plans.set(requestDigest, plan);
    const result = {
      handle: root.handle,
      workspaceId: workspace,
      rootPath: root.rootPath,
      rootDigest: root.rootDigest,
      treeDigest: prepared.treeDigest,
      requestDigest,
      expiresAt,
      operations: parsed.operations,
      changes: prepared.changes,
    };
    return PluginWorkspacePreview.parse(result);
  }

  async apply(actor: PluginActor, workspace: string, request: PluginWorkspaceBatchRequest & { requestDigest: string }) {
    this.#sweep(this.#ctx.now());
    const parsed = PluginWorkspaceBatchRequest.parse({ handle: request.handle, operations: request.operations });
    const root = this.#authorizeRoot(actor, workspace, parsed.handle);
    const requestDigest = stableDigest([root.rootDigest, parsed.operations]);
    if (requestDigest !== request.requestDigest) reject("consent_expired");
    const plan = this.#plans.get(requestDigest);
    if (
      !plan ||
      plan.consumed ||
      plan.expiresAt <= this.#ctx.now() ||
      !sameOperations(plan.operations, parsed.operations)
    )
      reject("consent_expired");

    // This is the all-or-nothing admission point. No operation has run until
    // every current version, destination and root identity has been checked.
    await this.#prepare(root, parsed.operations);
    plan.consumed = true;
    let applied = 0;
    try {
      for (const operation of parsed.operations) {
        await this.#applyOne(root.selectedRoot, operation);
        applied++;
      }
    } catch (error) {
      // The preflight was valid, so an error after the first mutation means an
      // external writer raced the batch. Never claim success or silently retry.
      if (applied > 0) reject("outcome_unknown");
      this.#fileError(error);
    }
    const current = await this.#assertRoot(root);
    const snapshot = await this.#files().readWorkspaceTree(current.selectedRoot, { maxFiles: 5000, maxDepth: 10 });
    return {
      handle: root.handle,
      requestDigest,
      applied: String(applied),
      rootDigest: current.rootDigest,
      treeDigest: stableDigest(snapshot.etag),
    };
  }

  #publicRoot(root: RootRecord): PluginWorkspaceRoot {
    return {
      handle: root.handle,
      workspaceId: root.workspaceId,
      rootPath: root.rootPath,
      rootDigest: root.rootDigest,
      treeDigest: root.treeDigest,
      expiresAt: root.expiresAt,
    };
  }

  #authorizeRoot(actor: PluginActor, workspace: string, handle: string) {
    this.#allowed(actor);
    const root = this.#roots.get(handle);
    if (
      !root ||
      root.workspaceId !== workspace ||
      root.actorId !== actor.id ||
      root.session !== actor.session ||
      root.expiresAt <= this.#ctx.now()
    )
      reject("scope_changed");
    return root;
  }

  async #assertRoot(root: RootRecord) {
    const files = this.#files();
    const currentWorkspace = this.#ctx.options.workspaceRoot?.(root.workspaceId);
    if (!currentWorkspace) reject("unsupported_channel");
    const selected = await files.resolveWorkspaceDirectory(currentWorkspace, root.rootPath).catch((error) => {
      this.#fileError(error);
    });
    const identity = await files.stat(selected.abs).catch(() => null);
    if (
      !identity ||
      selected.root !== root.workspaceRoot ||
      selected.abs !== root.selectedRoot ||
      Number(identity.dev) !== root.rootDev ||
      Number(identity.ino) !== root.rootIno
    )
      reject("scope_changed");
    return { ...root, workspaceRoot: selected.root, selectedRoot: selected.abs };
  }

  async #prepare(root: RootRecord, operations: readonly PluginWorkspaceOperation[]) {
    const files = this.#files();
    const current = await this.#assertRoot(root);
    const touched = new Set<string>();
    const shadowed = new Set<string>();
    const virtual = new Map<
      string,
      { kind: "file" | "dir"; version: string | undefined; empty?: boolean; fresh?: boolean }
    >();
    const changes: PluginWorkspaceChange[] = [];
    const inspect = async (path: string) => {
      if (shadowed.has(path)) reject("scope_changed");
      return virtual.get(path) ?? (await this.#inspect(current.selectedRoot, path));
    };
    for (const operation of operations) {
      const key = operation.type === "rename" ? `${operation.from}\0${operation.to}` : operation.path;
      if (touched.has(key)) {
        const repeatedPath = operation.type === "rename" ? null : operation.path;
        // Sequential transformations of a virtual entry are valid when the
        // current plan state still contains that entry. A second create or a
        // repeated rename remains ambiguous and is rejected before I/O.
        if (!repeatedPath || !virtual.has(repeatedPath) || operation.type === "create") reject("scope_changed");
      }
      touched.add(key);
      if (operation.type === "create") {
        const target = await files.resolveMutationTarget(current.selectedRoot, operation.path).catch((error) => {
          this.#fileError(error);
        });
        if (shadowed.has(operation.path) || virtual.has(operation.path) || (await files.lstat(target.abs).catch(() => null)))
          reject("scope_changed");
        virtual.set(operation.path, {
          kind: operation.kind,
          version: undefined,
          fresh: true,
          ...(operation.kind === "dir" ? { empty: true } : {}),
        });
        changes.push({
          type: "create",
          path: operation.path,
          beforeVersion: null,
          ...(operation.kind === "file" ? { afterBytes: bytes(operation.text ?? "") } : {}),
        });
        continue;
      }
      if (operation.type === "rename") {
        const source = await inspect(operation.from);
        const dest = await files.resolveMutationTarget(current.selectedRoot, operation.to).catch((error) => {
          this.#fileError(error);
        });
        if (
          shadowed.has(operation.to) ||
          virtual.has(operation.to) ||
          (!virtual.has(operation.to) && (await files.lstat(dest.abs).catch(() => null)))
        )
          reject("scope_changed");
        // Existing entries must be revalidated by the caller. A newly-created
        // entry in this same plan has no prior version and is already bound by
        // the earlier create operation.
        if (source.version !== undefined && !source.fresh) {
          if (!operation.expectedVersion || source.version !== operation.expectedVersion) reject("scope_changed");
        } else if (!source.fresh && operation.expectedVersion) {
          reject("scope_changed");
        }
        virtual.delete(operation.from);
        shadowed.add(operation.from);
        virtual.set(operation.to, source);
        changes.push({
          type: "rename",
          path: operation.from,
          from: operation.from,
          to: operation.to,
          ...(source.version ? { beforeVersion: source.version } : {}),
        });
        continue;
      }
      const source = await inspect(operation.path);
      if (source.version !== undefined && !source.fresh) {
        if (!operation.expectedVersion || source.version !== operation.expectedVersion) reject("scope_changed");
      } else if (!source.fresh && operation.expectedVersion) {
        reject("scope_changed");
      }
      if (operation.type === "replace" && source.kind !== "file") reject("scope_changed");
      if (operation.type === "delete" && source.kind === "dir" && !virtual.has(operation.path)) {
        const target = await files.resolveMutationTarget(current.selectedRoot, operation.path).catch((error) => {
          this.#fileError(error);
        });
        const entries = await files.readDirectory(target.abs);
        if (entries.length) reject("scope_changed");
      } else if (operation.type === "delete" && source.kind === "dir") {
        // A directory created or renamed earlier in the same plan is empty by
        // construction unless a later operation populated it.
        if (!source.empty || [...virtual.keys()].some((path) => path.startsWith(`${operation.path}/`)))
          reject("scope_changed");
      }
      if (operation.type === "delete") {
        virtual.delete(operation.path);
        shadowed.add(operation.path);
      }
      if (operation.type === "replace")
        // Keep the provenance of entries created by this plan. A replacement
        // changes their content, but it does not make them externally owned,
        // so a following rename or delete still needs no stale disk version.
        virtual.set(operation.path, {
          kind: "file",
          version: textVersion(operation.text),
          fresh: source.fresh === true,
        });
      changes.push({
        type: operation.type,
        path: operation.path,
        ...(source.version ? { beforeVersion: source.version } : {}),
        ...(operation.type === "replace" ? { afterBytes: bytes(operation.text) } : {}),
      });
    }
    return {
      changes,
      treeDigest: stableDigest((await files.readWorkspaceTree(current.selectedRoot, { maxFiles: 5000, maxDepth: 10 })).etag),
    };
  }

  async #inspect(root: string, path: string) {
    const files = this.#files();
    const target = await files.resolveMutationTarget(root, path).catch((error) => {
      this.#fileError(error);
    });
    const value = await files.lstat(target.abs).catch(() => null);
    if (!value || value.isSymbolicLink()) reject("scope_changed");
    if (value.isFile()) {
      const content = await files.readText(root, path);
      if (content.text === null || content.truncated) reject("scope_changed");
      return { abs: target.abs, kind: "file" as const, version: content.version, text: content.text, fresh: false };
    }
    if (value.isDirectory()) {
      const entries = await files.readDirectory(target.abs);
      return {
        abs: target.abs,
        kind: "dir" as const,
        version: `stat:${value.size}:${Math.trunc(value.mtimeMs)}`,
        text: undefined,
        empty: entries.length === 0,
        fresh: false,
      };
    }
    reject("scope_changed");
  }

  async #applyOne(root: string, operation: PluginWorkspaceOperation) {
    const files = this.#files();
    if (operation.type === "create") {
      await files.createEntry(root, operation.path, operation.kind, operation.kind === "file" ? (operation.text ?? "") : "");
    } else if (operation.type === "replace") {
      await files.writeText(root, operation.path, operation.text, operation.expectedVersion);
    } else if (operation.type === "rename") {
      await files.renameEntry(root, operation.from, operation.to, operation.expectedVersion);
    } else {
      await files.deleteEntry(root, operation.path, operation.expectedVersion);
    }
  }

  #files() {
    const files = this.#ctx.options.fileOps;
    if (!files) reject("unsupported_channel");
    return files;
  }

  #fileError(error: unknown): never {
    if (error && typeof error === "object" && "code" in error && "status" in error) {
      const fileError = error as { code?: unknown; status?: unknown };
      if (fileError.code === "file_conflict" || fileError.status === 404 || fileError.status === 403)
        reject("scope_changed");
      reject("permission_denied");
    }
    reject("scope_changed");
  }
}
