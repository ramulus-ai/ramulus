import { createHash } from "node:crypto";
import { type PluginDiagnostic, PluginDraft, pluginSourceManifest, validPluginPaths } from "@ramulus/core";
import type { ScriptPlan } from "./scripts.ts";

type Output = { ok: true; digest: string };
export type BuildResult =
  (Output & { script: ScriptPlan; program: string; lockDigest: string }) | { ok: false; diagnostic: PluginDiagnostic };
export type PluginBuilder = ((
  files: ReadonlyMap<string, string>,
  signal: AbortSignal,
  scope?: { workspace: string; owner: string; draft: string },
) => Promise<BuildResult>) & {
  /** Discard cached output and workers without disabling future checkpoints. */
  clear?: (workspace?: string, draft?: string) => void;
  close?: () => void;
};

export function digestOf(data: string) {
  return createHash("sha256").update(data).digest("hex");
}

export function sourceDigest(files: readonly { path: string; blobId: string }[]) {
  return digestOf(pluginSourceManifest(files));
}

// A damaged historical snapshot must not break an otherwise runnable installation.
export function verifiedRevisionFiles(
  snapshot: PluginDraft | undefined,
  workspaceId: string,
  draftId: string,
  revision: number,
  expectedDigest = snapshot?.sourceDigest,
) {
  if (
    !expectedDigest ||
    snapshot?.workspaceId !== workspaceId ||
    snapshot.draftId !== draftId ||
    snapshot.revision !== revision ||
    snapshot.sourceDigest !== expectedDigest
  )
    return;
  const files = PluginDraft.shape.files.safeParse(snapshot.files);
  if (
    !files.success ||
    !validPluginPaths(files.data.map((file) => file.path)) ||
    sourceDigest(files.data) !== expectedDigest
  )
    return;
  return files.data;
}
