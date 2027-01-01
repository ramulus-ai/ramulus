import { type PluginRun, PluginRunSummary, PluginRunTrace } from "@ramulus/core";
import { digestOf } from "./build.ts";
import type { PluginPackage } from "./catalog.ts";
import type { PluginStore } from "./ports.ts";

type Reference = { runId: string; startedAt: number; digest: string; trace?: PluginRunTrace };

export function diagnosticRef(workspace: string, id: string) {
  return digestOf(JSON.stringify(["ramulus.plugin.trace.v1", workspace, id])).slice(0, 24);
}
function identity(owner: string, installation: string) {
  return digestOf(JSON.stringify([owner, installation]));
}

function references(store: PluginStore, workspace: string, owner: string, id: string): Reference[] {
  const record = store.record(workspace, "recent", id);
  return record?.owner === owner && Array.isArray(record.data) ? record.data.slice(0, 10) : [];
}

/** The ring indexes existing durable receipts, never their payloads. Read the
 * current run record so interrupted effects reflect recovery after restart. */
export function rememberRun(
  store: PluginStore,
  owner: string,
  run: PluginRun,
  pkg: PluginPackage,
  startedAt: number,
  commandId: string,
) {
  const { workspaceId: workspace, installationId, runId } = run;
  const id = identity(owner, installationId);
  const previous = references(store, workspace, owner, id);
  const {
    installation: { digest },
    draftRevision,
    buildRef,
    approvalRef,
    activationRef,
  } = pkg;
  const trace: PluginRunTrace = {
    ...(draftRevision ? { sourceRevision: draftRevision } : {}),
    ...(buildRef ? { build: buildRef } : {}),
    ...(approvalRef ? { approval: approvalRef } : {}),
    ...(activationRef ? { activation: activationRef } : {}),
    invocation: diagnosticRef(workspace, commandId),
  };
  store.saveRecord({
    workspace,
    owner,
    kind: "recent",
    id,
    data: [{ runId, digest, startedAt, trace }, ...previous].slice(0, 10),
  });
}
/** Extend only an existing reference. Cleanup, deletion and retention must
 * win even when an external effect or a release arrives late. */
export function updateTrace(
  store: PluginStore,
  owner: string,
  run: PluginRun,
  change: { effect: string } | { release: string } | { at: number },
) {
  const { workspaceId: workspace, installationId, runId } = run;
  const id = identity(owner, installationId);
  const rows = references(store, workspace, owner, id);
  const row = rows.find((item) => item.runId === runId);
  if (!row?.trace) return;
  if ("at" in change) {
    if (row.trace.firstResultMs !== undefined || change.at < row.startedAt) return;
    row.trace.firstResultMs = change.at - row.startedAt;
  } else if ("effect" in change) {
    row.trace.effect = diagnosticRef(workspace, change.effect);
  } else {
    if (row.trace.release) return;
    row.trace.release = diagnosticRef(workspace, change.release);
  }
  store.saveRecord({ workspace, owner, kind: "recent", id, data: rows });
}
export function clearRecent(store: PluginStore, owner: string, installation: string) {
  const id = identity(owner, installation);
  for (const row of store.records("recent", undefined, id)) {
    if (row.id === id && row.owner === owner) store.eraseRecord(row.workspace, "recent", id);
  }
}

function external(run: PluginRun) {
  const effect = run.model
    ? "model"
    : run.push
      ? "push"
      : run.pull
        ? "pull"
        : run.task
          ? "test"
          : run.patchTarget === "index"
            ? "stage"
            : run.patchStatus
              ? "patch"
              : undefined;
  const status = run.model?.status ?? run.push?.status ?? run.pull?.status ?? run.task?.status ?? run.patchStatus;
  if (!status || !effect || status === "available") return {};
  const outcome =
    status === "unknown"
      ? "unknown"
      : status === "declined"
        ? "declined"
        : ["completed", "applied", "passed", "confirmed"].includes(status)
          ? "confirmed"
          : ["failed", "stale", "stopped", "unavailable"].includes(status)
            ? "failed"
            : "pending";
  return { effect, outcome };
}

export function recentRuns(
  store: PluginStore,
  workspace: string,
  owner: string,
  installation: string,
  includeTrace = false,
) {
  return references(store, workspace, owner, identity(owner, installation)).flatMap(
    ({ runId, digest, startedAt, trace }) => {
      const record = store.record(workspace, "run", runId);
      if (record?.owner !== owner) return [];
      const run = record.data as PluginRun;
      if (run.runId !== runId || run.workspaceId !== workspace || run.installationId !== installation) return [];
      const result = PluginRunSummary.safeParse({
        runId,
        digest,
        startedAt,
        actionId: run.actionId,
        generation: run.generation,
        mode: run.mode,
        status: run.status,
        ...(run.diagnostic ? { code: run.diagnostic.code } : {}),
        ...external(run),
        ...(includeTrace ? { trace: PluginRunTrace.safeParse(trace).data } : {}),
      });
      return result.success ? [result.data] : [];
    },
  );
}
