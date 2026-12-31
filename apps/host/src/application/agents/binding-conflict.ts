import { createHmac, randomBytes } from "node:crypto";
import type { AccountChange, BindingReviewConflict, ExecutorBinding } from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";

type Edit = Extract<AccountChange, { action: "bind" | "unbind" }>;
type Row = ExecutorBinding | null | undefined;

// Per-Host, bounded, transient comparison data only. Never used to accept or replay a command.
const key = randomBytes(32);
function tag(value: unknown) {
  return createHmac("sha256", key).update(JSON.stringify(value)).digest("hex");
}

function auth(row: Row, fallback: "inherited" | "native_default") {
  const target = row && !row.inheritAuth ? row.target : undefined;
  const state = target?.kind ?? fallback;
  return {
    state,
    tag:
      !target || target.kind === "native_default"
        ? state
        : tag(Object.entries(target).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  };
}

function sourceOf(parent: Row): "implicit" | "executor_default" | "project" {
  if (!parent || parent.inheritAuth || parent.scope.kind === "workspace") return "implicit";
  return parent.scope.kind;
}

function snapshot(row: Row, parent?: Row) {
  const env = row?.envOverrides ?? {};
  const others = Object.keys(env)
    .filter((name) => name !== "HTTP_PROXY" && name !== "HTTPS_PROXY")
    .sort();
  return {
    authentication: auth(row, "inherited"),
    parent: auth(parent, "native_default"),
    parentSource: sourceOf(parent),
    customBinary: row?.customBinary == null ? null : tag(row.customBinary),
    httpProxy: Object.hasOwn(env, "HTTP_PROXY") ? tag(env.HTTP_PROXY) : null,
    httpsProxy: Object.hasOwn(env, "HTTPS_PROXY") ? tag(env.HTTPS_PROXY) : null,
    environment: others.length ? tag(others.map((name) => [name, env[name]])) : null,
  };
}

type Snapshot = ReturnType<typeof snapshot>;
type Entry = { until: number; value: Snapshot };
const snapshots = new WeakMap<CommandStore, Map<string, Entry>>();

function remember(repo: CommandStore, id: string, value: Snapshot) {
  const entries = snapshots.get(repo) ?? new Map<string, Entry>();
  snapshots.set(repo, entries);
  entries.delete(id);
  if (entries.size >= 256) {
    const oldest = entries.keys().next();
    if (!oldest.done) entries.delete(oldest.value);
  }
  entries.set(id, { until: Date.now() + 10 * 60_000, value });
}

function previewKey(origin: string, edit: Edit, version: string) {
  const { version: _version, reviewProtocol: _protocol, ...intent } = edit;
  return tag(["preview", origin, intent, version]);
}

function revisionKey(origin: string, executor: string, scope: ExecutorBinding["scope"], revision: number) {
  return tag(["revision", origin, executor, scope, revision]);
}

export function rememberPreview(
  repo: CommandStore,
  origin: string,
  edit: Edit,
  version: string,
  row: Row,
  parent: Row,
) {
  remember(repo, previewKey(origin, edit, version), snapshot(row, parent));
}

// Take the snapshot inside the transaction, publish only once it has committed.
export function pendingRevision(repo: CommandStore, origin: string, row: ExecutorBinding) {
  const id = revisionKey(origin, row.executor, row.scope, row.updatedAt);
  const value = snapshot(row);
  return () => remember(repo, id, value);
}

export class BindingConflictError extends CommandError {
  readonly detail: BindingReviewConflict;
  constructor(detail: BindingReviewConflict) {
    super("command_conflict", "Account settings changed. Preview the change again.");
    this.detail = detail;
  }
}

export function bindingConflict(
  repo: CommandStore,
  origin: string,
  edit: Edit,
  reason: BindingReviewConflict["reason"],
  row: Row,
  parent?: Row,
) {
  const revision = edit.action === "bind" ? edit.input.expectedRevision : edit.expectedRevision;
  const selected = edit.action === "bind" ? edit.input : row;
  // A stale version must match the exact preview. A revision is only a baseline for an unsigned edit.
  const id = edit.version
    ? previewKey(origin, edit, edit.version)
    : selected && revision != null
      ? revisionKey(origin, selected.executor, selected.scope, revision)
      : undefined;
  const entry = id && snapshots.get(repo)?.get(id);
  const before = entry && entry.until > Date.now() ? entry.value : undefined;
  const changes: BindingReviewConflict["changes"] = [];
  if (before) {
    const current = snapshot(row, parent);
    for (const field of ["authentication", "parent"] as const) {
      if (field === "parent" && (!edit.version || parent === undefined)) continue;
      if (before[field].tag !== current[field].tag)
        changes.push({ field, before: before[field].state, current: current[field].state });
    }
    if (edit.version && parent !== undefined && before.parentSource !== current.parentSource)
      changes.push({ field: "parentSource", before: before.parentSource, current: current.parentSource });
    for (const field of ["customBinary", "httpProxy", "httpsProxy", "environment"] as const) {
      if (before[field] !== current[field])
        changes.push({ field, before: before[field] ? "set" : "unset", current: current[field] ? "set" : "unset" });
    }
  }
  return new BindingConflictError({
    kind: "binding_review_conflict",
    reason,
    baseline: before ? (edit.version ? "preview" : "revision") : "unknown",
    changes,
  });
}
