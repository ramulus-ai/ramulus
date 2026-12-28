import { createHash } from "node:crypto";
import { type PluginDiagnostic, pluginSourceManifest } from "@ramulus/core";
import type { ScriptPlan } from "./scripts.ts";

type Output = { ok: true; digest: string };
export type BuildResult =
  (Output & { script: ScriptPlan; program: string; lockDigest: string }) | { ok: false; diagnostic: PluginDiagnostic };
export type PluginBuilder = ((
  files: ReadonlyMap<string, string>,
  signal: AbortSignal,
  scope?: { workspace: string; owner: string; draft: string },
) => Promise<BuildResult>) & { close?: (workspace?: string, draft?: string) => void };

export function digestOf(data: string) {
  return createHash("sha256").update(data).digest("hex");
}

export function sourceDigest(files: readonly { path: string; blobId: string }[]) {
  return digestOf(pluginSourceManifest(files));
}
