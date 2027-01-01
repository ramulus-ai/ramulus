import { PluginBuildHistory, type PluginDraft } from "@ramulus/core";
import type { PluginContext } from "./context.ts";

export function buildHistory(ctx: PluginContext, workspace: string, owner: string, id: string): PluginBuildHistory {
  const row = ctx.repo.plugins.record(workspace, "buildHistory", id);
  return row?.owner === owner ? (PluginBuildHistory.safeParse(row.data).data ?? []) : [];
}

/** Same transaction as the phase change. Keep attempts distinct on retry,
 * including when cancellation removed the current build ID. No source text,
 * filesystem paths, credentials or compiler messages are copied into history. */
export function recordBuildPhase(
  ctx: PluginContext,
  owner: string,
  draft: PluginDraft,
  changes?: {
    saved: number;
    removed: number;
    fileIndex?: number;
  },
) {
  const { workspaceId: workspace, draftId: id, revision, status } = draft;
  if (!revision || status === "editing" || status === "proposed") return;
  const attempts = buildHistory(ctx, workspace, owner, id);
  const previous = attempts[0];
  const at = ctx.now();
  const last = previous?.steps.at(-1)?.status;
  if (status === "queued") {
    if (previous && last && ["queued", "checking", "building", "sampling"].includes(last))
      previous.steps.push({ status: "superseded", at });
    attempts.unshift({
      revision,
      ...(draft.buildId ? { buildId: draft.buildId } : {}),
      steps: [{ status, at }],
      ...(changes ? { changes } : {}),
    });
  } else if (previous?.revision === revision) {
    if (last === status) return;
    previous.steps.push({ status, at });
  } else {
    // A Host upgraded with a pending build can only attest to its interruption.
    attempts.unshift({ revision, steps: [{ status, at }] });
  }
  ctx.repo.plugins.saveRecord({ workspace, owner, kind: "buildHistory", id, data: attempts.slice(0, 5) });
}
