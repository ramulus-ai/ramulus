import {
  acceptsPluginValue,
  type ChangedFile,
  examplePluginValue,
  isPluginTextAction,
  type PluginAction,
  type PluginActionDocs,
  type PluginCapability,
  type PluginDependencySummary,
  type PluginExtensions,
  PluginFrame,
  type PluginNode,
  type PluginPrivateState,
  type PluginRunProgress,
  type PluginStateKeys,
  type PluginTaskIssue,
  type PluginWorkspaceOperation,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { digestOf } from "./build.ts";
import { reject } from "./context.ts";
import type { PluginStore } from "./ports.ts";

/** Durable, code-free instruction for a qualified private executor. Installed
 * objects are addressed separately so catalog reads never load guest code. */
export interface ScriptPlan {
  runtime: "quickjs-wasm-v1";
  programDigest: string;
  /** Verified lock metadata, in the plan digest but never sent to the guest. */
  dependencies?: PluginDependencySummary[];
  extensions?: PluginExtensions;
  description?: string;
  actionDocs?: Record<string, PluginActionDocs>;
  /** Package-wide reference data. Never part of the guest program. */
  guide?: string;
  /** The compiler supplied the sample because the author only declared presets. */
  summaryOnly?: true;
  actions: PluginAction[];
  view: boolean;
  flagKeys?: string[];
  state?: PluginPrivateState;
  stateKeys?: PluginStateKeys;
}
export type PluginProgram = { builtin: "changes-ranking"; script?: never } | { script: ScriptPlan; builtin?: never };

export interface ScriptEvent {
  slot: string;
  expected: string;
  value?: boolean | string;
}
export type ScriptOutput = (
  | { kind: "result"; value: unknown }
  | { kind: "view"; root: PluginNode; expected: string; flags: Record<string, boolean> }
) & { replacement?: string; writes?: PluginPrivateState; workspacePlan?: readonly PluginWorkspaceOperation[] };
export type StagedTestFile = { path: string; version: string; text: string };
export type StagedTest = { subject: StagedTestFile; test: StagedTestFile; helpers?: StagedTestFile[] };
/** A safe phase marker. Never forward compiler text, file names or guest errors. */
export class StagedTestError extends Error {
  readonly issue: PluginTaskIssue;
  constructor(issue: PluginTaskIssue) {
    super(issue);
    this.issue = issue;
  }
}

/** Only a measured limit inside the isolated guest is attributable to a package.
 * The process pool, Host deadline and cancellation use ordinary errors. */
export class ScriptBudgetError extends Error {
  constructor(reason: "quota_exceeded" | "runner_timeout") {
    super(reason);
  }
}

export interface PluginScriptRuntime {
  readonly stagedModules?: boolean;
  runTest?: (files: StagedTest, signal: AbortSignal, beforeRun: () => void) => Promise<boolean>;
  readonly runtime: ScriptPlan["runtime"];
  execute(request: {
    requestHook?: boolean;
    program: string;
    action: PluginAction;
    input: unknown;
    flags: Record<string, boolean>;
    event?: ScriptEvent;
    files: readonly ChangedFile[];
    tree?: WorkspaceTreeSnapshot;
    selection?: SelectedFile;
    selectedFiles?: readonly SelectedFile[];
    state?: PluginPrivateState;
    signal: AbortSignal;
    progress?: (value: PluginRunProgress) => void;
  }): Promise<ScriptOutput>;
}

/** Host-owned, relative-path directory metadata. The guest never receives an
 * absolute root, file handles, directory handles or file contents through this
 * snapshot. */
export type WorkspaceTreeSnapshot = Readonly<{
  files: readonly string[];
  truncated: boolean;
  digest: string;
}>;

/** Stable, synthetic tree used only for authoring samples and qualification.
 * It must never be confused with a real workspace snapshot. */
export function syntheticTree(): WorkspaceTreeSnapshot {
  return {
    files: ["src/index.ts", "src/summary.test.ts"],
    truncated: false,
    digest: digestOf("plugin-sample-tree-v1"),
  };
}

export function primaryAction(pkg: PluginProgram) {
  if (pkg.builtin) return "open";
  const id = pkg.script.actions[0]?.id;
  if (!id) reject("incompatible_contract");
  return id;
}
export function textActions(pkg: PluginProgram) {
  return (pkg.script?.actions ?? []).flatMap((action) =>
    isPluginTextAction(action) && action.input.kind === "string" && !(pkg.script?.view && action.id === "open")
      ? [{ actionId: action.id, maxBytes: Math.min(16384, action.input.maxBytes ?? 16384) }]
      : [],
  );
}
export type SelectedFile = { path: string; version: string; text?: string; diff?: string };
export type ReadSelectedFile = (
  workspace: string,
  path: string,
  scope: { text: boolean; diff: boolean; write?: boolean },
  signal: AbortSignal,
) => Promise<SelectedFile>;
export const stateCapabilities = ["state.read", "state.write"] as const;
export const selectionCapabilities = [
  "workspace.directory.read",
  "workspace.files.read",
  "workspace.files.write",
  "workspace.files.watch",
  "workspace.diff.read",
  "workspace.patch.propose",
  "workspace.patch.apply",
  "git.stage",
  "model.request",
  "agent.delegate",
  "task.run",
] as const;
export function selectsFile(uses: readonly PluginCapability[]) {
  return uses.includes("workspace.files.read") || uses.includes("workspace.diff.read");
}
export function declaredCapabilities(action: PluginAction) {
  return [...action.uses, ...action.optionalUses];
}
export function actionPermissions(pkg: PluginProgram, ids: readonly string[]) {
  if (!pkg.script) return;
  const all = pkg.script.actions;
  return ids.map((id) => {
    const action = all.find((a) => a.id === id);
    if (!action) reject("not_found");
    return { id, uses: declaredCapabilities(action) };
  });
}
export function scriptPermissions(pkg: PluginProgram, ids: readonly string[]) {
  if (!pkg.script) return undefined;
  return [...new Set(pkg.script.actions.filter((a) => ids.includes(a.id)).flatMap(declaredCapabilities))].sort();
}
export function selectionActions(pkg: PluginProgram, ids?: readonly string[]) {
  const actions = pkg.script?.actions
    .filter((a) => (!ids || ids.includes(a.id)) && selectsFile(a.uses))
    .map((a) => a.id);
  return actions?.length ? { selectionActions: actions } : {};
}
export function syntheticFile(uses: readonly PluginCapability[]): SelectedFile {
  return {
    path: "src/summary.ts",
    version: digestOf("sample-v1"),
    ...(uses.includes("workspace.files.read") ? { text: "export const total = 2;" } : {}),
    ...(uses.includes("workspace.diff.read")
      ? { diff: "@@ -1 +1 @@\n-export const total = 1;\n+export const total = 2;\n\\ No newline at end of file\n" }
      : {}),
  };
}
export function programSource(pkg: PluginProgram, ids?: readonly string[]) {
  if (selectionActions(pkg, ids).selectionActions) return "selection" as const;
  if (pkg.builtin) return "workspace.changes.read" as const;
  if (pkg.script.actions.some((a) => (!ids || ids.includes(a.id)) && a.uses.includes("state.read")))
    return "state" as const;
  if (pkg.script.actions.some((a) => (!ids || ids.includes(a.id)) && a.uses.includes("workspace.directory.read")))
    return "workspace.directory.read" as const;
  return pkg.script.actions.some((a) => (!ids || ids.includes(a.id)) && a.uses.includes("workspace.changes.read"))
    ? ("workspace.changes.read" as const)
    : ("sample" as const);
}
export function programDigest(pkg: PluginProgram) {
  return digestOf(JSON.stringify(pkg.script ?? pkg.builtin));
}

export function sampleInput(action: PluginAction) {
  const sample = "Atlas\nMaple\nAtlas\natlas\nCedar";
  const value =
    isPluginTextAction(action) && acceptsPluginValue(action.input, sample) && acceptsPluginValue(action.output, sample)
      ? sample
      : examplePluginValue(action.input);
  if (!acceptsPluginValue(action.input, value)) reject("incompatible_contract");
  return value;
}

export function loadProgram(store: PluginStore, workspace: string, id: string, script: ScriptPlan) {
  const entry = store.record(workspace, "program", `${id}.${script.programDigest}`);
  if (!entry || typeof entry.data !== "string" || digestOf(entry.data) !== script.programDigest)
    reject("digest_mismatch");
  return entry.data;
}
export function storeProgram(
  store: PluginStore,
  workspace: string,
  id: string,
  owner: string,
  script: ScriptPlan,
  program: string,
  now: number,
) {
  const key = `${id}.${script.programDigest}`;
  if (digestOf(program) !== script.programDigest) reject("digest_mismatch");
  const existing = store.record(workspace, "program", key);
  if (existing) {
    if (existing.owner !== owner) reject("digest_mismatch");
    if (existing.data === program) return;
    if (typeof existing.data === "string" && digestOf(existing.data) === script.programDigest)
      reject("digest_mismatch");
    // Only a successful build of the exact addressed artifact can repair
    // its damaged cache entry. Quota or sample failure rolls this back.
    store.eraseRecord(workspace, "program", key);
  }
  const remaining = 64 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(program));
  if (store.usage(workspace, "program", owner).bytes > remaining) {
    store.collectOwnerPrograms(workspace, owner, now);
    if (store.usage(workspace, "program", owner).bytes > remaining) reject("quota_exceeded");
  }
  store.saveRecord({ workspace, kind: "program", id: key, owner, data: program }, true);
}

/** Give the client fresh opaque tokens on every successful render. Guest slots
 * never double as authority, even if a guest supplies its own serialized nodes. */
export function bindScriptFrame(
  root: PluginNode,
  instance: string,
  generation: number,
  revision: number,
  acceptsLink: (actionId: string, carriesNote: boolean) => boolean,
  allowOfflinePage = false,
) {
  const frame = PluginFrame.parse({ protocol: 1, instance, generation, revision, root });
  const slots = new Map<string, string>();
  const queue = [frame.root];
  while (queue.length) {
    const node = queue.pop();
    if (!node) break;
    if (
      (node.kind === "actionLink" || node.kind === "annotation" || node.kind === "webView") &&
      node.actionId &&
      !acceptsLink(node.actionId, node.kind === "annotation")
    )
      reject("incompatible_contract");
    if (allowOfflinePage && node.kind === "webView") frame.offlinePage = true;
    if ("children" in node) queue.push(...node.children);
    if ("event" in node) {
      const token = newId("pe");
      slots.set(token, node.event);
      node.event = token;
    }
  }
  return { frame: PluginFrame.parse(frame), slots };
}
