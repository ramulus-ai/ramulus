import { z } from "zod";
import { PluginAutomationRequest } from "./automation.ts";
import { PluginDependencyChanges, PluginInstalledAccess, PluginVersionChanges } from "./changes.ts";
import { restrictedPluginBuild } from "./channel.ts";
import { PluginSourceBaseline } from "./directory.ts";
import { PluginExtensions } from "./extensions.ts";
import { PluginAction, PluginCapability } from "./manifest.ts";
import { PluginModelState } from "./model-review.ts";
import { PluginPullState, PluginPushState } from "./pulls.ts";
import { PluginProvenance, PluginRegistryCopy, PluginRegistryCredit } from "./registry.ts";
import { pluginSourceLimits } from "./source-files.ts";
import { PluginTestTarget, stagedHelperLimit } from "./staged-tests.ts";
import { PluginSyncDecision } from "./sync.ts";
import {
  acceptsPluginValue,
  boundedJson,
  decodePluginJson,
  PluginDigest,
  PluginLocalId,
  PluginPath,
  PluginRef,
  PluginText,
  PluginValueSchema,
} from "./values.ts";
import {
  PluginDraftProgress,
  PluginDraftStatus,
  PluginEvent,
  PluginFrame,
  PluginInput,
  PluginInstallationStatus,
  PluginProgress,
  PluginRunStatus,
} from "./views.ts";
import { PluginWorkspaceOperation } from "./workspace.ts";

/** Host-owned catalog namespace. This reserved address is not a filesystem workspace or an execution grant. */
export const PLUGIN_HOME = "plugin-home";

// Unsaved, operator-only calculations do not produce a command receipt, view
// lease, cached projection or run history. All references are immutable.
export const PluginTextTrial = z.strictObject({
  draftId: PluginRef,
  revision: z.int().positive(),
  digest: PluginDigest,
  actionId: PluginLocalId,
  input: PluginText.refine((s) => !/[\p{Cs}]/u.test(s)),
});
export type PluginTextTrial = z.infer<typeof PluginTextTrial>;
export const PluginTextRequest = z.union([
  PluginTextTrial,
  PluginTextTrial.omit({ draftId: true, revision: true }).extend({
    installationId: PluginRef,
    generation: z.int().positive(),
    safetyRevision: z.int().nonnegative(),
  }),
]);
export type PluginTextRequest = z.infer<typeof PluginTextRequest>;
// Presentation hints for both drafts and installations. The Host rechecks
// the selected action against the exact program before executing it.
const textActions = z
  .array(z.strictObject({ actionId: PluginLocalId, maxBytes: z.int().min(0).max(16384) }))
  .max(64)
  .optional();
export const PluginTextResult = z.strictObject({
  revision: z.int().positive(),
  digest: PluginDigest,
  actionId: PluginLocalId,
  result: PluginText.refine((s) => !/[\p{Cs}]/u.test(s)),
});
export function isPluginTextAction(action: PluginAction) {
  return (
    action.entries.length === 1 &&
    action.entries[0]?.kind === "script" &&
    action.input.kind === "string" &&
    action.output.kind === "string" &&
    !action.uses.length &&
    !action.optionalUses.length &&
    action.effects.every((e) => e === "read")
  );
}
const operation = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.strictObject({
    type: z.literal(type),
    commandId: PluginRef.refine((id) => id.length >= 8),
    workspaceId: PluginRef,
    ...shape,
  });
const installation = { installationId: PluginRef, expectedGeneration: z.int().positive() };
const pluginInput = z.unknown().refine((v) => boundedJson(v, 8, 8192, 256 * 1024));
export function decodePluginInput(raw: string) {
  return decodePluginJson(raw, pluginInput);
}
const preview = { draftId: PluginRef, revision: z.int().positive() };

/** An operator selects a saved version for a new conversation. No source,
 * credentials, grants or sample content travel in the chat command. */
export const PluginEditReference = z.strictObject({
  ...preview,
  hostId: PluginRef,
  dataEpoch: PluginRef,
  workspaceId: PluginRef,
  sourceDigest: PluginDigest,
});
export type PluginEditReference = z.infer<typeof PluginEditReference>;
const retainedData = z.enum(["restore", "discard"]).optional();
const activation = { expectedGeneration: z.int().nonnegative(), digest: PluginDigest };

/** Human review is a private, non-cacheable read. Only the short-lived reference goes into a command. */
export const PluginSelectionRequest = z
  .strictObject({
    installationId: PluginRef,
    actionId: PluginLocalId,
    generation: z.int().positive(),
    input: pluginInput,
    path: PluginPath,
    /** Optional additional paths explicitly selected by the operator. The first
     * path remains the compatibility anchor for the existing single-file flow. */
    paths: z
      .array(PluginPath)
      .min(1)
      .max(32)
      .refine((paths) => new Set(paths).size === paths.length)
      .optional(),
    testTarget: PluginTestTarget.optional(),
  })
  .superRefine((request, ctx) => {
    if (request.paths && !request.paths.includes(request.path))
      ctx.addIssue({ code: "custom", path: ["paths"], message: "paths must include path" });
  });
export type PluginSelectionRequest = z.infer<typeof PluginSelectionRequest>;
export const PluginSelectedFile = z.strictObject({
  path: PluginPath,
  version: PluginDigest,
  text: z.string().max(65536).optional(),
  diff: z.string().max(65536).optional(),
});
export type PluginSelectedFile = z.infer<typeof PluginSelectedFile>;
export const PluginSelectionReview = z.strictObject({
  handle: PluginRef,
  version: PluginDigest,
  path: PluginPath,
  text: z.string().max(65536).optional(),
  diff: z.string().max(65536).optional(),
  files: z.array(PluginSelectedFile).min(1).max(32),
  expiresAt: z.int().positive(),
});
export type PluginSelectionReview = z.infer<typeof PluginSelectionReview>;
export const PluginTaskRequest = z.strictObject({ runId: PluginRef });
const stagedTestFile = z.strictObject({ path: PluginPath, version: PluginDigest, text: z.string().max(65536) });
export const PluginTaskReview = z.strictObject({
  subject: stagedTestFile,
  test: stagedTestFile,
  helpers: z.array(stagedTestFile).max(stagedHelperLimit).optional(),
  snapshot: PluginDigest,
  handle: PluginRef,
  requestDigest: PluginDigest,
  expiresAt: z.int().positive(),
});
export type PluginTaskReview = z.infer<typeof PluginTaskReview>;
export const PluginTaskIssue = z.enum(["compile", "dependencies", "isolation", "timeout"]);
export type PluginTaskIssue = z.infer<typeof PluginTaskIssue>;
export const PluginTask = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("unavailable"), snapshot: PluginDigest, issue: PluginTaskIssue.optional() }),
  z.strictObject({ status: z.literal("available") }),
  z.strictObject({
    status: z.enum(["checking", "running", "rechecking", "stale", "stopped"]),
    snapshot: PluginDigest,
  }),
  z.strictObject({ status: z.literal("passed"), snapshot: PluginDigest, exitCode: z.literal(0) }),
  z.strictObject({ status: z.literal("failed"), snapshot: PluginDigest, exitCode: z.literal(1) }),
]);
export type PluginTask = z.infer<typeof PluginTask>;
export const PluginPatch = z.strictObject({
  stage: z
    .strictObject({
      branch: z.string().min(1).max(255),
      head: z
        .string()
        .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
        .nullable(),
      handle: PluginRef,
      requestDigest: PluginDigest,
      expiresAt: z.int().positive(),
    })
    .optional(),
  approval: z
    .strictObject({ handle: PluginRef, requestDigest: PluginDigest, expiresAt: z.int().positive() })
    .optional(),
  version: PluginDigest,
  path: PluginPath,
  before: z.string().max(65536),
  after: z.string().max(65536),
});
export type PluginPatch = z.infer<typeof PluginPatch>;
const selections = z.array(PluginLocalId).min(1).max(64).optional();
const sourceKind = z.enum(["sample", "workspace.changes.read", "workspace.directory.read", "selection", "state"]);
/** v1 private state has no free text, opaque blobs or computed keys. */
const stateName = z
  .string()
  .regex(/^[a-z][A-Za-z0-9-]{0,47}$/)
  .refine((key) => key !== "constructor" && key !== "prototype");
/** Map current public field names to immutable v1 storage IDs within this installation. */
export const PluginStateKeys = z.record(stateName, stateName).refine((values) => {
  const ids = Object.values(values);
  return ids.length > 0 && ids.length <= 64 && new Set(ids).size === ids.length;
});
export type PluginStateKeys = z.infer<typeof PluginStateKeys>;
export const PluginPrivateState = z
  .record(stateName, z.union([z.boolean(), z.int()]))
  .refine((values) => Object.keys(values).length <= 64);
export type PluginPrivateState = z.infer<typeof PluginPrivateState>;
export const PluginCommands = [
  operation("plugin.selection", {
    installationId: PluginRef,
    generation: z.int().positive(),
    actionId: PluginLocalId,
    paths: z
      .array(z.string().min(1).max(4096))
      .min(1)
      .max(1000)
      .refine((paths) => new Set(paths).size === paths.length && boundedJson(paths, 2, 1001, 128 * 1024)),
  }),
  operation("plugin.invoke", {
    installationId: PluginRef,
    generation: z.int().positive(),
    actionId: PluginLocalId,
    input: pluginInput,
    resourceRefs: z.array(PluginRef).max(64).default([]),
  }),
  operation("plugin.input", { ...PluginInput.omit({ commandId: true }).shape }),
  operation("plugin.cancel", { runId: PluginRef }),
  operation("plugin.view.release", { runId: PluginRef, lease: PluginRef }),
  ...(restrictedPluginBuild
    ? []
    : ([
        operation("plugin.workspace.batch.apply", { runId: PluginRef, handle: PluginRef, requestDigest: PluginDigest }),
        operation("plugin.model.send", { runId: PluginRef, handle: PluginRef, requestDigest: PluginDigest }),
        operation("plugin.model.process", { runId: PluginRef, handle: PluginRef, requestDigest: PluginDigest }),
        operation("plugin.pull.create", { runId: PluginRef, handle: PluginRef, requestDigest: PluginDigest }),

        operation("plugin.git.push", { runId: PluginRef, handle: PluginRef, requestDigest: PluginDigest }),
        operation("plugin.automation.approve", { handle: PluginRef, requestDigest: PluginDigest }),
        operation("plugin.automation.revoke", { authorizationId: PluginRef }),
        operation("plugin.hook.approve", { handle: PluginRef, requestDigest: PluginDigest }),
        operation("plugin.hook.revoke", { authorizationId: PluginRef }),
        operation("plugin.task.start", { runId: PluginRef, handle: PluginRef, requestDigest: PluginDigest }),
        operation("plugin.git.stage", { runId: PluginRef, handle: PluginRef, requestDigest: PluginDigest }),
        operation("plugin.patch.apply", { runId: PluginRef, handle: PluginRef, requestDigest: PluginDigest }),
        operation("plugin.safeMode", { enabled: z.boolean(), expectedRevision: z.int().nonnegative() }),
        operation("plugin.enable", installation),
        operation("plugin.disable", installation),
        operation("plugin.pin", { ...installation, pinned: z.boolean() }),
        operation("plugin.rollback", {
          ...installation,
          generation: z.int().positive(),
          digest: PluginDigest,
          stateReview: PluginDigest.optional(),
        }),
        operation("plugin.uninstall", { ...installation, deleteData: z.boolean() }),
        operation("plugin.operation.run", {
          ...installation,
          actionId: PluginLocalId,
          digest: PluginDigest,
          handle: PluginRef,
        }),
        operation("plugin.tool.access", {
          ...installation,
          digest: PluginDigest,
          binding: PluginDigest,
          actionId: PluginLocalId,
          agentId: PluginRef,
          enabled: z.boolean(),
        }),
        operation("plugin.device.access", {
          ...installation,
          digest: PluginDigest,
          binding: PluginDigest,
          deviceId: PluginRef,
          enabled: z.boolean(),
        }),
        operation("plugin.permission.revoke", { ...installation, agentId: PluginRef }),
        operation("plugin.data.delete", installation),
        operation("plugin.draft.create", { title: z.string().trim().min(1).max(128) }),
        operation("plugin.draft.delete", {
          draftId: PluginRef,
          revision: z.int().nonnegative(),
          agentId: PluginRef.optional(),
        }),
        operation("plugin.draft.cancel", preview),
        operation("plugin.draft.retry", preview),
        operation("plugin.sync", { decision: PluginSyncDecision }),
        operation("plugin.draft.applyCopy", { ...preview, sourceDigest: PluginDigest, original: PluginEditReference }),
        operation("plugin.draft.import", {
          handle: PluginRef,
          sourceDigest: PluginDigest,
          replace: z
            .strictObject({
              draftId: PluginRef,
              revision: z.int().positive(),
              sourceDigest: PluginDigest,
              reviewedBaseline: PluginDigest.optional(),
              hostId: PluginRef,
              dataEpoch: PluginRef,
            })
            .optional(),
        }),
        operation("plugin.draft.fork", {
          ...preview,
          title: z.string().trim().min(1).max(128),
          installed: z
            .strictObject({ expectedGeneration: z.int().positive(), digest: PluginDigest, sourceDigest: PluginDigest })
            .optional(),
        }),
        operation("plugin.draft.checkpoint", {
          draftId: PluginRef,
          baseRevision: z.int().nonnegative(),
          editingBase: z
            .strictObject({ hostId: PluginRef, dataEpoch: PluginRef, sourceDigest: PluginDigest })
            .optional(),
          files: z.array(z.strictObject({ path: PluginPath, blobId: PluginDigest })).max(pluginSourceLimits.files),
          deletes: z.array(PluginPath).max(pluginSourceLimits.files),
        }),
        operation("plugin.preview.start", {
          ...preview,
          mode: z.enum(["sample", "read"]),
          /** Restore the default text sample only if this exact previous view has expired. */
          resumeRunId: PluginRef.optional(),
          actionId: PluginLocalId.optional(),
          input: pluginInput.optional(),
        }),
        operation("plugin.preview.stop", { runId: PluginRef }),
        operation("plugin.service.start", {
          ...installation,
          serviceId: PluginLocalId,
          binding: PluginDigest,
          digest: PluginDigest,
          seconds: z.int().min(60).max(3600),
        }),
        operation("plugin.service.stop", { ...installation, serviceId: PluginLocalId, runId: PluginRef }),
        operation("plugin.service.reconcile", {
          ...installation,
          serviceId: PluginLocalId,
          runId: PluginRef,
          digest: PluginDigest,
          binding: PluginDigest,
        }),
        operation("plugin.host.trust", {
          ...installation,
          // System trust covers this version. Agent access covers only the reviewed tool.
          actionId: PluginLocalId,
          digest: PluginDigest,
          binding: PluginDigest,
          trusted: z.boolean(),
          agents: z.array(PluginRef).max(32),
        }),
        operation("plugin.keep", { ...preview, digest: PluginDigest, actionId: PluginLocalId, runId: PluginRef }),
        operation("plugin.propose", {
          ...preview,
          digest: PluginDigest,
          requestedActions: z.array(PluginLocalId).min(1).max(64),
        }),
        operation("plugin.prepare", {
          proposalId: PluginRef,
          retainedData,
          acceptStateKeys: z.literal(true).optional(),
          stateReview: PluginDigest.optional(),
          systemReview: PluginDigest.optional(),
          ...activation,
        }),
        operation("plugin.activate", { operationId: PluginRef, ...activation }),
      ] as const)),
] as const;
export const PluginCommand = z.discriminatedUnion("type", PluginCommands);
export type PluginCommand = z.infer<typeof PluginCommand>;
export function isPluginCommand(command: { type: string }): command is PluginCommand {
  return PluginCommands.some((schema) => schema.shape.type.value === command.type);
}
export const PluginChangeSlot = z.enum(["workspace.panel", "selection", "conversation.result"]);
export type PluginChangeSlot = z.infer<typeof PluginChangeSlot>;
/** Public display credit for one revision, never an update or trust binding. */
export const PluginSourceCredit = restrictedPluginBuild
  ? z.never()
  : z.discriminatedUnion("kind", [
      PluginRegistryCredit.pick({ kind: true, attribution: true }).extend({ adapted: z.boolean() }),
      z.strictObject({
        kind: z.literal("author"),
        repository: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/),
        adapted: z.boolean(),
      }),
    ]);
export function pluginSourceCredit(provenance: PluginProvenance | undefined, adapted: boolean) {
  if (!provenance || (provenance.kind !== "registry" && provenance.kind !== "author")) return;
  const result = PluginSourceCredit.safeParse(
    provenance.kind === "registry"
      ? { kind: "registry", attribution: provenance.attribution, adapted }
      : { kind: "author", repository: provenance.repository, adapted },
  );
  return result.success ? result.data : undefined;
}

export const PluginInstallation = z.strictObject({
  ...PluginExtensions.shape,
  /** Only the compiler-generated sample would open. Offer the preset controls instead. */
  summaryOnly: (restrictedPluginBuild ? z.never() : z.literal(true)).optional(),
  sourceCredit: PluginSourceCredit.optional(),
  /** First generation since the most recent uninstall. Scoped to an installation and Host. */
  installedGeneration: z.int().positive().optional(),
  /** Opt-in catalog hint for the first action. Never a permission or a persisted grant. */
  changeSlots: z
    .array(PluginChangeSlot)
    .max(3)
    .refine((slots) => new Set(slots).size === slots.length)
    .optional(),
  textActions,
  selectionActions: selections,
  /** Opt-in presentation hint. Action IDs and their order never change when an adapter is absent. */
  unavailableActions: selections,
  /** Local repair instructions apply only to inaccessible trusted entry points. */
  bunRepair: z
    .strictObject({
      distribution: z.enum(["desktop", "self-managed"]),
      actions: z
        .array(PluginLocalId)
        .min(1)
        .max(64)
        .refine((ids) => new Set(ids).size === ids.length),
    })
    .optional(),
  /** Opt-in recovery hints are projections. They are never used for authorization. */
  restoredGeneration: z.int().positive().optional(),
  dataLocked: z.literal(true).optional(),
  unavailable: z.enum(["isolation_unavailable", "incompatible_contract"]).optional(),
  view: z.literal("open").optional(),
  entry: z.literal("script").optional(),
  pinned: z.boolean().optional(),
  installationId: PluginRef,
  workspaceId: PluginRef,
  generation: z.int().positive(),
  digest: PluginDigest,
  origin: z.enum(["builtin", "private"]),
  title: z.string().min(1).max(128),
  status: PluginInstallationStatus,
  actions: z.array(PluginLocalId).max(64),
});
export type PluginInstallation = z.infer<typeof PluginInstallation>;
const diagnosticFields = z.strictObject({
  code: z.enum([
    "endpoint_unavailable",
    "draft_conflict",
    "stale_frame",
    "generation_conflict",
    "type_error",
    "dependency_unsupported",
    "unsupported_channel",
    "incompatible_contract",
    "isolation_unavailable",
    "permission_denied",
    "consent_expired",
    "scope_changed",
    "digest_mismatch",
    "revoked",
    "policy_expired",
    "quota_exceeded",
    "runner_timeout",
    "host_cooldown",
    "health_failed",
    "state_conflict",
    "delivery_pending",
    "offline",
    "outcome_unknown",
    "interrupted",
  ]),
  hint: z.literal("split_host").optional(),
  /** Earliest time to recheck this group. Never authorizes a replay. */
  retryAt: z.int().positive().max(8_640_000_000_000_000).optional(),
  file: PluginPath.optional(),
  line: z.int().positive().optional(),
  column: z.int().positive().optional(),
  retry: z.enum(["refresh", "edit", "reauthorize", "reconcile", "none"]),
});
export const PluginDiagnostic = diagnosticFields.refine(({ code, retryAt, retry }) =>
  code === "host_cooldown" ? retryAt !== undefined && retry === "none" : retryAt === undefined,
);
export type PluginDiagnostic = z.infer<typeof PluginDiagnostic>;

const diagnosticRef = z.string().regex(/^[0-9a-f]{24}$/);
/** Correlation only. Never include a raw receipt, event, lease or workspace identity. */
export const PluginRunTrace = z.strictObject({
  sourceRevision: z.int().positive().optional(),
  build: diagnosticRef.optional(),
  approval: diagnosticRef.optional(),
  activation: diagnosticRef.optional(),
  invocation: diagnosticRef,
  effect: diagnosticRef.optional(),
  release: diagnosticRef.optional(),
  firstResultMs: z.int().nonnegative().optional(),
});
export type PluginRunTrace = z.infer<typeof PluginRunTrace>;

/** Only the operator's installed calls. No sample content, prompts, handles or source locations. */
export const PluginRunSummary = z.strictObject({
  trace: PluginRunTrace.optional(),
  runId: PluginRef,
  actionId: PluginLocalId,
  generation: z.int().positive(),
  digest: PluginDigest,
  startedAt: z.int().nonnegative().max(8_640_000_000_000_000),
  status: PluginRunStatus,
  mode: z.enum(["read", "sample"]),
  code: PluginDiagnostic.shape.code.optional(),
  effect: z.enum(["stage", "patch", "model", "pull", "push", "test"]).optional(),
  outcome: z.enum(["pending", "confirmed", "unknown", "declined", "failed"]).optional(),
});
export type PluginRunSummary = z.infer<typeof PluginRunSummary>;
const stateChange = z.strictObject({
  renamed: z.array(z.strictObject({ from: stateName, to: stateName })).max(64),
  hidden: z.array(stateName).max(64),
  visible: z.array(stateName).max(64),
  review: PluginDigest,
});

type AutomationField =
  | { name: string; kind: "boolean" }
  | { name: string; kind: "integer"; min: number | undefined; max: number | undefined }
  | { name: string; kind: "enum"; values: ("all" | "staged" | "unstaged")[] };

/** Only offer forms whose bounded controls can satisfy the installed action.
 * An optional field the operator cannot supply can be left out. */
export function pluginAutomationControls(input: PluginValueSchema) {
  if (input.kind !== "object") return;
  const fields: AutomationField[] = [];
  const defaults: PluginAutomationRequest["input"] = {};
  for (const [name, original] of Object.entries(input.properties)) {
    if (!/^[a-z][A-Za-z0-9-]{0,47}$/.test(name)) continue;
    let field = original;
    while (field.kind === "optional" || field.kind === "nullable") field = field.inner;
    if (field.kind === "boolean") {
      fields.push({ name, kind: "boolean" });
      defaults[name] = false;
    } else if (field.kind === "integer" || field.kind === "number") {
      const min = field.min === undefined ? undefined : Math.ceil(field.min);
      const max = field.max === undefined ? undefined : Math.floor(field.max);
      const value = Math.max(min ?? -Infinity, Math.min(0, max ?? Infinity));
      if (!Number.isSafeInteger(value) || !acceptsPluginValue(field, value)) continue;
      fields.push({ name, kind: "integer", min, max });
      defaults[name] = value;
    } else if (field.kind === "enum") {
      const values = [...new Set(field.values.filter((v) => v === "all" || v === "staged" || v === "unstaged"))];
      if (!values[0]) continue;
      fields.push({ name, kind: "enum", values });
      defaults[name] = values[0];
    }
  }
  if (!acceptsPluginValue(input, defaults) || !PluginAutomationRequest.shape.input.safeParse(defaults).success) return;
  return { fields, defaults };
}

export const PluginRetainedCredit = z.strictObject({ provenance: PluginRegistryCredit, adapted: z.boolean() });
const PluginDraftLink = z.strictObject({ agentId: PluginRef.optional(), latestRevision: z.int().positive() });
export const PluginDetails = z
  .strictObject({
    /** Local operator only. A share always targets this installed generation's read-only panel. */
    deviceAccess: (restrictedPluginBuild
      ? z.never()
      : z.strictObject({
          binding: PluginDigest,
          devices: z
            .array(z.strictObject({ id: PluginRef, name: z.string().min(1).max(256), enabled: z.boolean() }))
            .max(256)
            .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length),
        })
    ).optional(),
    /** What the installed actions declare. Running them still requires current Host authorization. */
    actionAccess: (restrictedPluginBuild ? z.never() : PluginInstalledAccess).optional(),
    seq: z.int().nonnegative(),
    /** Workspace-local review options. An empty action list permits managing prior subscriptions only. */
    automation: z
      .strictObject({
        actionIds: z
          .array(PluginLocalId)
          .max(64)
          .refine((ids) => new Set(ids).size === ids.length),
        scheduleSuccess: z.boolean(),
        turnEnd: z.boolean(),
      })
      .optional(),
    /** A public catalog attribution can outlive the editable source. */
    retainedCredit: PluginRetainedCredit.optional(),
    /** A visible draft that produced this installation. Recheck ownership on open. */
    authoring: PluginDraftLink.extend({
      draftId: PluginRef,
      /** A hint for the editable original only. Check the current draft before reading any source. */
      update: (restrictedPluginBuild
        ? z.never()
        : z.union([
            z.strictObject({ kind: z.literal("registry"), entryId: PluginRegistryCopy.shape.entryId }),
            z.strictObject({ kind: z.enum(["directory", "author"]) }),
          ])
      ).optional(),
      installed: z
        .strictObject({
          revision: z.int().positive(),
          sourceDigest: PluginDigest,
          provenance: PluginProvenance.optional(),
        })
        .optional(),
    }).optional(),
    recent: z.array(PluginRunSummary).max(10).optional(),
    installation: PluginInstallation,
    source: sourceKind,
    agents: z.array(z.strictObject({ id: PluginRef, name: z.string().max(512) })).max(64),
    history: z
      .array(
        z.strictObject({
          generation: z.int().positive(),
          draftRevision: z.int().positive().optional(),
          digest: PluginDigest,
          source: sourceKind,
          actions: z.array(PluginLocalId).min(1).max(64),
          rollbackUnavailable: z.literal(true).optional(),
          dependencyChanges: PluginDependencyChanges.nullable().optional(),
          stateChange: stateChange.optional(),
        }),
      )
      .max(10),
    storedBytes: z.int().nonnegative(),
    privateState: PluginPrivateState.optional(),
    preservedState: PluginPrivateState.optional(),
    stateKeys: PluginStateKeys.optional(),
    preferences: z
      .record(
        z.string().regex(/^[a-z][A-Za-z0-9-]{0,47}$/),
        z.union([z.boolean(), z.enum(["all", "staged", "unstaged"])]),
      )
      .optional(),
  })
  .refine(
    ({ installation, actionAccess }) =>
      !actionAccess ||
      (installation.origin === "private" &&
        actionAccess.length === installation.actions.length &&
        actionAccess.every((action, index) => action.id === installation.actions[index])),
  );
export type PluginDetails = z.infer<typeof PluginDetails>;
export const PluginCatalog = z.strictObject({
  canManage: z.boolean(),
  safeMode: z.strictObject({ enabled: z.boolean(), revision: z.int().nonnegative() }).optional(),
  items: z.array(PluginInstallation).max(50),
  retained: z
    .array(
      PluginInstallation.pick({ installationId: true, title: true, generation: true, digest: true }).extend({
        storedBytes: z.int().positive(),
        /** Opens the original draft for a new review. No source or permissions are restored here. */
        reinstall: PluginDraftLink.optional(),
      }),
    )
    .max(50)
    .optional(),
  cursor: PluginRef.nullable(),
  seq: z.int().nonnegative(),
});
export type PluginCatalog = z.infer<typeof PluginCatalog>;
export const PluginSystemAccess = z.strictObject({
  /** A confirmed initialization error suspended this version's system grant. */
  loadFailed: z.literal(true).optional(),
  serviceIssue: z.enum(["outcome_unknown", "interrupted", "host_cooldown"]).optional(),
  serviceRetryAt: PluginDiagnostic.shape.retryAt,
  /** Identifies the durable run that needs operator reconciliation. It is
   * present only when serviceIssue is present and never acts as authority. */
  serviceIssueRunId: PluginRef.optional(),
  service: z
    .strictObject({
      runId: PluginRef,
      expiresAt: z.int().positive(),
      // Only present for the current local operator's live service.
      worker: z.strictObject({ pid: z.int().positive(), lastActivityAt: z.int().positive() }).optional(),
      state: z.enum(["starting", "running", "stopping"]),
    })
    .optional(),
  members: z
    .array(z.strictObject({ installationId: PluginRef, digest: PluginDigest, title: z.string().min(1).max(128) }))
    .max(128),

  binding: PluginDigest,
  principal: z.string().min(1).max(128),
  version: z.string().min(1).max(64),
  digest: PluginDigest,
  bytes: z.int().positive(),
  trusted: z.boolean(),
  agents: z.array(PluginRef).max(32),
  eligible: z.array(PluginRef).max(256),
});
export type PluginSystemAccess = z.infer<typeof PluginSystemAccess>;
export const PluginToolAccess = PluginSystemAccess.pick({ binding: true, agents: true, eligible: true });
export type PluginToolAccess = z.infer<typeof PluginToolAccess>;

/** Static author data. These inputs are for discovery only, independent of
 * the input/output samples used to preview a registered or native operation. */
const summary = z
  .string()
  .max(512)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u)
  .trim()
  .min(1);
export const PluginActionDocs = z.strictObject({
  description: summary.optional(),
  examples: z
    .array(
      z.strictObject({
        input: z.unknown().refine((v) => boundedJson(v, 8, 512, 1024)),
        description: summary.optional(),
      }),
    )
    .min(1)
    .max(4)
    .optional(),
});
export type PluginActionDocs = z.infer<typeof PluginActionDocs>;
export function validPluginActionExamples({ input, examples }: PluginActionDocs & { input: PluginValueSchema }) {
  return !examples || examples.every((example) => acceptsPluginValue(input, example.input));
}

const discovery = {
  pluginDescription: summary.optional(),
  examples: PluginActionDocs.shape.examples,
  guide: z.literal(true).optional(),
};

/** Host-issued, generation-bound description of an Agent-callable action. */
export const PluginAgentTool = z
  .strictObject({
    ...discovery,
    id: PluginRef,
    title: z.string().min(1).max(256),
    description: z.string().min(1).max(512),
    workspaceId: PluginRef,
    installationId: PluginRef,
    actionId: PluginLocalId,
    generation: z.int().positive(),
    digest: PluginDigest,
    entry: z.enum(["builtin", "script", "host", "web", "toolRef"]),
    input: PluginValueSchema,
    output: PluginValueSchema,
    effects: z.array(z.enum(["read", "localState", "workspaceWrite", "external", "background", "native"])).max(6),
    uses: z.array(PluginCapability).max(32),
    optionalUses: z.array(PluginCapability).max(32),
    command: z.strictObject({
      type: z.literal("plugin.invoke"),
      installationId: PluginRef,
      actionId: PluginLocalId,
      generation: z.int().positive(),
    }),
  })
  .refine(validPluginActionExamples);
export type PluginAgentTool = z.infer<typeof PluginAgentTool>;
export const PluginAgentTools = z.array(PluginAgentTool).max(256);
export type PluginAgentTools = z.infer<typeof PluginAgentTools>;
const jsonField = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
  .refine(
    (name) =>
      !/^(?:constructor|prototype)$|token|secret|password|authorization|cookie|credential|api[_-]?key/i.test(name),
  );
export const PluginJsonRead = z.strictObject({
  kind: z.literal("json"),
  network: z.literal("public").optional(),
  url: z.string().max(1024),
  field: z.array(jsonField).min(1).max(8),
  output: z.union([
    z.enum(["boolean", "number"]),
    z
      .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/))
      .min(1)
      .max(16)
      .refine((values) => new Set(values).size === values.length),
  ]),
});
export type PluginJsonRead = z.infer<typeof PluginJsonRead>;
export const PluginOperation = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("program"),
    program: z.string().max(4096),
    sha256: PluginDigest,
    args: z.array(z.string().max(256)).max(16),
    principal: z.string().max(128),
  }),
  z.strictObject({ kind: z.literal("health"), url: z.string().max(1024) }),
  PluginJsonRead,
]);
export type PluginOperation = z.infer<typeof PluginOperation>;
export function pluginOperationCapability(target: PluginOperation) {
  if (target.kind === "program") return "tool.invoke";
  return target.kind === "json" && target.network === "public" ? "network.request" : "connector.call";
}
export function pluginOperationOutput(target: PluginOperation) {
  if (target.kind !== "json") return "boolean";
  return Array.isArray(target.output) ? "string" : target.output;
}
export function acceptsOperationResult(target: PluginOperation, value: unknown): value is boolean | number | string {
  if (typeof value !== pluginOperationOutput(target)) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string")
    return target.kind === "json" && Array.isArray(target.output) && target.output.includes(value);
  return typeof value === "boolean";
}
// A measurement is selected once in the trusted UI. Neither the source URL
// nor a window title, driver reference or revision may cross this boundary.
export const PluginMeasurementRequest = z.strictObject({ installationId: PluginRef, actionId: PluginLocalId });
export const PluginMeasurementReview = z.strictObject({
  handle: PluginRef,
  expiresAt: z.int().positive(),
  kind: z.enum(["browser", "window"]),
  label: z
    .string()
    .min(1)
    .max(320)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  targetId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_.:-]+$/),
  dimension: z.enum(["width", "height"]),
});
export type PluginMeasurementReview = z.infer<typeof PluginMeasurementReview>;
export const PluginMeasurementReviews = z.array(PluginMeasurementReview).max(16);
export const PluginOperationReview = z.strictObject({
  handle: PluginRef,
  expiresAt: z.int().positive(),
  directory: z.string().max(4096),
  target: PluginOperation,
});
export type PluginOperationReview = z.infer<typeof PluginOperationReview>;
export const PluginDescription = z
  .strictObject({
    ...discovery,
    description: PluginActionDocs.shape.description,
    installation: PluginInstallation,
    action: PluginAction,
    systemAccess: PluginSystemAccess.optional(),
    operation: PluginOperationReview.optional(),
    toolAccess: PluginToolAccess.optional(),
    availableOptional: z.array(PluginCapability).max(32).optional(),
  })
  .refine(({ action, examples }) => validPluginActionExamples({ input: action.input, examples }))
  .refine(
    ({ action, operation }) =>
      !operation ||
      (action.entries[0]?.kind === "toolRef" &&
        action.output.kind === pluginOperationOutput(operation.target) &&
        action.uses[0] === pluginOperationCapability(operation.target)),
  )
  .refine(
    ({ action, availableOptional }) =>
      !availableOptional ||
      (new Set(availableOptional).size === availableOptional.length &&
        availableOptional.every((cap) => action.optionalUses.includes(cap))),
  );
export type PluginDescription = z.infer<typeof PluginDescription>;

const actionPermissions = z
  .array(z.strictObject({ id: PluginLocalId, uses: z.array(PluginCapability).max(32) }))
  .min(1)
  .max(64)
  .optional();
export const PluginDraft = z.strictObject({
  sourceOrigin: PluginSourceBaseline.optional(),
  provenance: PluginProvenance.optional(),
  actionPermissions,
  quickKeep: z.literal(true).optional(),
  textActions,
  draftId: PluginRef,
  workspaceId: PluginRef,
  title: z.string().min(1).max(128),
  revision: z.int().nonnegative(),
  status: PluginDraftStatus,
  progress: PluginDraftProgress.optional(),
  buildId: PluginRef.optional(),
  sourceDigest: PluginDigest.optional(),
  previewRevision: z.int().positive().optional(),
  retainedRevisions: z.array(z.int().positive()).max(4096).optional(),
  previewDigest: PluginDigest.optional(),
  previewAction: PluginLocalId.optional(),
  previewSource: sourceKind.optional(),
  selectionActions: selections,
  scriptActions: z.array(PluginLocalId).min(1).max(64).optional(),
  lockDigest: PluginDigest.optional(),
  runId: PluginRef.optional(),
  diagnostic: PluginDiagnostic.optional(),
  files: z.array(z.strictObject({ path: PluginPath, blobId: PluginDigest })).max(pluginSourceLimits.files),
});
export type PluginDraft = z.infer<typeof PluginDraft>;
/** Editable head, available only to the current author. No local directory
 * or ambient filesystem permission is accepted from either side. */
export const PluginEditingBase = PluginDraft.pick({
  draftId: true,
  workspaceId: true,
  revision: true,
  files: true,
  sourceDigest: true,
}).extend({ hostId: PluginRef, dataEpoch: PluginRef });
export type PluginEditingBase = z.infer<typeof PluginEditingBase>;
export const PluginDraftIndex = z.strictObject({
  seq: z.int().nonnegative(),
  items: z
    .array(
      PluginDraft.pick({ draftId: true, title: true, revision: true, status: true, progress: true }).extend({
        sourceCredit: PluginSourceCredit.optional(),
        modifiedSinceImport: z.literal(true).optional(),
      }),
    )
    .max(100),
});
export const PluginRevision = z.strictObject({
  revision: z.int().positive(),
  files: PluginDraft.shape.files,
  source: z.string().max(pluginSourceLimits.fileBytes).optional(),
});
export const PluginRun = z.strictObject({
  systemCall: z.enum(["loading", "invoking", "stopped"]).optional(),
  serviceExpiresAt: z.int().positive().optional(),
  /** An operator acknowledgement that a stopped service's external outcome
   * remains unknown. This only clears the restart guard. */
  serviceRecovery: z.strictObject({ at: z.int().nonnegative(), commandId: PluginRef.optional() }).optional(),
  model: PluginModelState.optional(),
  task: PluginTask.optional(),
  pull: PluginPullState.optional(),
  push: PluginPushState.optional(),
  suggestion: PluginPatch.optional(),
  workspacePlan: z.array(PluginWorkspaceOperation).max(64).optional(),
  patchTarget: z.literal("index").optional(),
  patchStatus: z.enum(["applying", "applied", "declined", "unknown"]).optional(),
  progress: PluginProgress.optional(),
  seq: z.int().nonnegative().optional(),
  runId: PluginRef,
  workspaceId: PluginRef,
  installationId: PluginRef,
  generation: z.int().positive(),
  actionId: PluginLocalId,
  status: PluginRunStatus,
  mode: z.enum(["sample", "read"]),
  frame: PluginFrame.optional(),
  sampleInput: pluginInput.optional(),
  result: z
    .unknown()
    .refine((value) => boundedJson(value, 8, 8192, 256 * 1024))
    .optional(),
  diagnostic: PluginDiagnostic.optional(),
});
export type PluginRun = z.infer<typeof PluginRun>;
export const PluginProposal = z.strictObject({
  changes: PluginVersionChanges.optional(),
  systemReview: PluginSystemAccess.pick({
    binding: true,
    members: true,
    principal: true,
    digest: true,
    version: true,
  })
    .extend({
      services: z
        .array(
          z.strictObject({ title: z.string().min(1).max(128), actionId: PluginLocalId, expiresAt: z.int().positive() }),
        )
        .max(2)
        .optional(),
    })
    .optional(),
  /** Operator-only review of a private schema change. No saved values. */
  stateChange: stateChange.optional(),
  stateConflict: z.literal(true).optional(),
  stateKeys: PluginStateKeys.optional(),
  actionPermissions,
  retainedBytes: z.int().nonnegative().optional(),
  entry: z.literal("script").optional(),
  source: sourceKind,
  capabilities: z.array(PluginCapability).max(32).optional(),
  proposalId: PluginRef,
  workspaceId: PluginRef,
  draftId: PluginRef,
  revision: z.int().positive(),
  digest: PluginDigest,
  expectedGeneration: z.int().nonnegative(),
  expiresAt: z.int().positive(),
  requestedActions: z.array(PluginLocalId).min(1).max(64),
});
export type PluginProposal = z.infer<typeof PluginProposal>;
export const PluginBuildHistory = z
  .array(
    z.strictObject({
      revision: z.int().positive(),
      buildId: PluginRef.optional(),
      changes: z
        .strictObject({
          saved: z.int().min(0).max(pluginSourceLimits.files),
          removed: z.int().min(0).max(pluginSourceLimits.files),
          fileIndex: z
            .int()
            .min(0)
            .max(pluginSourceLimits.files - 1)
            .optional(),
        })
        .optional(),
      steps: z
        .array(
          z.strictObject({
            status: PluginDraftStatus.exclude(["editing", "proposed"]),
            at: z.int().min(0).max(8640000000000000),
          }),
        )
        .min(1)
        .max(6),
    }),
  )
  .max(5);
export type PluginBuildHistory = z.infer<typeof PluginBuildHistory>;
export const PluginActivity = z.strictObject({
  installedRevision: z.int().positive().optional(),
  editOriginal: PluginEditReference.optional(),
  conversationDraftCount: z.int().min(1).max(100).optional(),
  buildHistory: PluginBuildHistory.optional(),
  installation: PluginInstallation.nullable(),
  seq: z.int().nonnegative(),
  draft: PluginDraft.nullable(),
  proposal: PluginProposal.nullable(),
  run: PluginRun.nullable(),
});
export type PluginActivity = z.infer<typeof PluginActivity>;
export const PluginChanges = z.strictObject({
  seq: z.int().nonnegative(),
  events: z.array(PluginEvent).max(100),
  reset: z.boolean(),
});
export type PluginChanges = z.infer<typeof PluginChanges>;
