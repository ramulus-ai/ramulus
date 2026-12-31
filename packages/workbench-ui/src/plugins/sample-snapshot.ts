import { type PluginDraft, type PluginNode, type PluginRun, pluginSampleChanges } from "@ramulus/core";

export const sampleLifetime = 30 * 60_000;

// Match the Host's sampleInput and the two built-in dedupe examples exactly.
// A string returned by a plugin, even for a synthetic input, can be private.
const textInput = "Atlas\nMaple\nAtlas\natlas\nCedar";
const textExamples = [
  { input: textInput, result: textInput },
  { input: textInput, result: "Atlas\nMaple\natlas\nCedar" },
  { input: textInput, result: "Atlas\nMaple\nCedar" },
] as const;

export function textSample(input: string, result: string | undefined) {
  return textExamples.find((item) => item.input === input && item.result === result);
}

const examples = pluginSampleChanges.map(({ path, area, additions, deletions }) => ({
  path,
  area,
  lines: (additions ?? 0) + (deletions ?? 0),
}));

type Snapshot = {
  session: AbortSignal;
  workspace: string;
  draft: string;
  generation: number;
  instance: string;
  revision: number;
  seen: number;
  rows: number[];
};

export function sampleRow(index: number) {
  return examples[index];
}

// Only indexes into bundled synthetic data can survive a lost callback. Do not
// copy labels, inputs, events, free-form text or arbitrary output from the frame.
function sampleRows(node: PluginNode, rows: number[]) {
  if ("children" in node) {
    for (const child of node.children) sampleRows(child, rows);
  } else if (node.kind === "meter") {
    const index = examples.findIndex(
      (item) => item.path === node.label && item.lines === node.value && (!node.area || item.area === node.area),
    );
    if (index !== -1 && !rows.includes(index)) rows.push(index);
  }
}

export function sampleSnapshot(
  previous: Snapshot | null,
  session: AbortSignal,
  draft: PluginDraft,
  run: PluginRun | null,
  now: number,
  online: boolean,
): Snapshot | null {
  if (
    session.aborted ||
    !run ||
    run.mode !== "sample" ||
    run.workspaceId !== draft.workspaceId ||
    run.runId !== draft.runId ||
    run.installationId !== draft.draftId ||
    run.generation !== draft.previewRevision ||
    run.actionId !== draft.previewAction
  )
    return null;
  const same =
    previous &&
    previous.session === session &&
    previous.workspace === draft.workspaceId &&
    previous.draft === draft.draftId &&
    previous.generation === run.generation &&
    previous.instance === run.runId;
  const retained = same && now >= previous.seen && now - previous.seen < sampleLifetime ? previous : null;
  if (run.diagnostic?.code === "stale_frame" && !run.frame) return retained;
  if (run.diagnostic || !run.frame || run.frame.instance !== run.runId || run.frame.generation !== run.generation)
    return null;
  if (!online || run.status !== "succeeded" || (same && previous.revision === run.frame.revision)) return retained;
  const rows: number[] = [];
  sampleRows(run.frame.root, rows);
  return rows.length
    ? {
        session,
        workspace: draft.workspaceId,
        draft: draft.draftId,
        generation: run.generation,
        instance: run.runId,
        revision: run.frame.revision,
        seen: now,
        rows,
      }
    : null;
}
