import {
  acceptsPluginValue,
  boundedJson,
  decodePluginJson,
  examplePluginValue,
  isPluginMeasurement,
  PluginAction,
  PluginActionDocs,
  type PluginDependencySummary,
  PluginDiagnostic,
  PluginDigest,
  PluginEffects,
  PluginExtensions,
  PluginGuideText,
  PluginLocalId,
  PluginPath,
  PluginPrivateState,
  PluginStateKeys,
  PluginValueSchema,
  pluginGuidePath,
  pluginSourceEntry,
  pluginSourceLimits,
  validPluginActionExamples,
  validPluginModelHook,
} from "@ramulus/core";
import { optionalSteps, sdkDeclarations } from "@ramulus/core/plugin-author";
import { z } from "zod";
import { type BuildResult, digestOf, type PluginBuilder } from "../application/plugins/build.ts";
import { cachedBuilder } from "../application/plugins/build-cache.ts";
import {
  type ScriptPlan,
  selectionCapabilities,
  selectsFile,
  stateCapabilities,
} from "../application/plugins/scripts.ts";
import { compilerProgram } from "./compile-worker.ts";
import { CompilerPool } from "./compiler-pool.ts";
import { lockPath, resolvePluginLock } from "./dependencies.ts";
import { typeDigest } from "./system-declarations.ts";

const maxBytes = pluginSourceLimits.bytes;
const declared = z
  .array(z.enum(["workspace.changes.read", "git.pr.draft", "git.push", ...selectionCapabilities, ...stateCapabilities]))
  .max(3 + selectionCapabilities.length + stateCapabilities.length)
  .refine((caps) => new Set(caps).size === caps.length);
// A package can offer independent workflows. Only an individual action
// receives a capability set, and the default view uses the whole declaration.
const uses = declared.refine(
  (caps) =>
    (!(caps.includes("git.pr.draft") || caps.includes("git.push")) ||
      (caps.length === 2 && caps.includes("workspace.changes.read"))) &&
    (!(caps.includes("agent.delegate") || caps.includes("model.request")) ||
      (caps.length === 2 && caps.includes("workspace.diff.read"))) &&
    (!caps.includes("task.run") || (caps.length === 2 && caps.includes("workspace.files.read"))) &&
    (!caps.includes("state.write") || caps.includes("state.read")) &&
    (!caps.includes("state.read") || !selectsFile(caps)) &&
    (!caps.includes("workspace.files.write") || caps.includes("workspace.files.read")) &&
    (!caps.includes("workspace.files.watch") ||
      (caps.includes("workspace.directory.read") &&
        caps.every(
          (cap) =>
            cap === "workspace.files.watch" || cap === "workspace.directory.read" || cap === "workspace.changes.read",
        ))) &&
    (!caps.includes("git.stage") ||
      (caps.includes("workspace.patch.apply") && !caps.includes("workspace.files.write"))) &&
    (!caps.includes("workspace.patch.apply") || caps.includes("workspace.patch.propose")) &&
    (!caps.includes("workspace.patch.propose") || caps.includes("workspace.files.read")),
);
const action = z
  .strictObject({
    ...PluginActionDocs.shape,
    id: PluginLocalId,
    export: z.string().regex(/^[A-Za-z_$][\w$]*$/),
    uses,
    optionalUses: z.array(z.enum(optionalSteps)).length(1).optional(),
    input: PluginValueSchema,
    output: PluginValueSchema,
  })
  .refine(validPluginActionExamples)
  .refine((a) => !a.uses.includes("git.stage") && !a.uses.includes("git.push"))
  .refine((a) => !a.optionalUses || uses.safeParse([...a.uses, ...a.optionalUses]).success);
const compiled = z.strictObject({
  compiler: z.literal("6.0.3"),
  summaryOnly: z.literal(true).optional(),
  operations: z
    .array(
      z.strictObject({
        id: PluginLocalId,
        opRef: PluginLocalId,
        capability: z.enum(["tool.invoke", "connector.call", "network.request", "browser.session", "computer.window"]),
        sample: z.union([z.boolean(), z.number(), z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/)]),
      }),
    )
    .min(1)
    .max(32)
    .optional(),
  host: z
    .strictObject({
      tools: z
        .array(
          z
            .strictObject({
              ...PluginActionDocs.shape,
              id: PluginLocalId,
              input: PluginValueSchema,
              output: PluginValueSchema,
              stream: z.enum(["text", "items"]).optional(),
              service: z.literal(true).optional(),
              onRequest: z.literal(true).optional(),
              onEvent: z.literal(true).optional(),
              onResponse: z.literal(true).optional(),
              onUsage: z.literal(true).optional(),
              sample: z.unknown().refine((value) => boundedJson(value, 8, 8192, 32768)),
            })
            .refine(validPluginActionExamples),
        )
        .min(1)
        .max(64),
      modules: z.array(z.string()).min(1).max(pluginSourceLimits.files),
      split: z.boolean(),
    })
    .optional(),
  meta: z.strictObject({
    ...PluginExtensions.shape,
    description: PluginActionDocs.shape.description,
    title: z.string().trim().min(1).max(128),
    uses: z
      .array(
        z.union([
          declared.element,
          z.enum([
            "host.full",
            "tool.invoke",
            "connector.call",
            "network.request",
            "browser.session",
            "computer.window",
          ]),
        ]),
      )
      .max(32)
      .refine((caps) => new Set(caps).size === caps.length),
    viewUses: uses.optional(),
    state: PluginPrivateState.optional(),
    stateKeys: PluginStateKeys.optional(),
  }),
  flagKeys: z
    .array(
      z
        .string()
        .regex(/^[a-z][A-Za-z0-9-]{0,47}$/)
        .refine((k) => k !== "constructor" && k !== "prototype"),
    )
    .max(64)
    .optional(),
  views: z.array(z.literal("open")).max(1),
  actions: z.array(action).max(64),
  modules: z.array(z.tuple([PluginPath, z.string()])).max(pluginSourceLimits.files),
  imports: z
    .array(z.tuple([PluginPath, z.array(z.tuple([z.string(), z.string()])).max(256)]))
    .max(pluginSourceLimits.files),
  page: z
    .string()
    .min(1)
    .refine((code) => Buffer.byteLength(code) <= 64 * 1024)
    .optional(),
});
const parsed = z.union([z.strictObject({ diagnostic: PluginDiagnostic }), compiled]);
export type ScriptArtifact = z.infer<typeof compiled> & { entry: string; lockDigest: string; digest: string };
const serializedScript = compiled.extend({ entry: PluginPath, lockDigest: PluginDigest, digest: PluginDigest });
export function readScriptArtifact(program: string) {
  const script = decodePluginJson(program, serializedScript, 4 * maxBytes);
  const { entry, lockDigest, digest, ...output } = script;
  if (
    digestOf(JSON.stringify([lockDigest, output])) !== digest ||
    (script.host && !script.modules.length
      ? !pluginSourceEntry([entry])
      : pluginSourceEntry(script.modules.map(([name]) => name)) !== entry)
  )
    throw Error("digest_mismatch");
  return script;
}

type Compilation =
  | { ok: true; script: ScriptArtifact; lockDigest: string; dependencies: PluginDependencySummary[]; guide?: string }
  | Extract<BuildResult, { ok: false }>;
const fail = (code: PluginDiagnostic["code"], file?: string): Compilation => ({
  ok: false,
  diagnostic:
    code === "interrupted"
      ? { code, retry: "refresh" }
      : { code, retry: code === "runner_timeout" ? "refresh" : "edit", ...(file ? { file } : {}) },
});
type BuildScope = NonNullable<Parameters<PluginBuilder>[2]>;
async function compile(
  entry: string,
  files: [string, string][],
  dependencies: [string, string][],
  signal: AbortSignal,
  runtime?: { pool: CompilerPool; scope: BuildScope },
) {
  const pool = runtime?.pool ?? new CompilerPool();
  try {
    const request = JSON.stringify({
      entry,
      files: files.filter(([path]) => path !== lockPath && path !== pluginGuidePath),
      dependencies,
      sdk: sdkDeclarations,
    });
    return await pool.run(runtime?.scope ?? { workspace: "", owner: "", draft: "" }, request, signal);
  } finally {
    if (!runtime) pool.close();
  }
}

export async function compilePlugin(
  input: ReadonlyMap<string, string>,
  signal: AbortSignal,
  runtime?: { pool: CompilerPool; scope: BuildScope },
): Promise<Compilation> {
  signal.throwIfAborted();
  if (input.size === 0 || input.size > pluginSourceLimits.files) return fail("quota_exceeded");
  const files = [...input].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const entry = pluginSourceEntry(files.map(([path]) => path));
  if (!entry) return fail("dependency_unsupported");
  const guide = input.get(pluginGuidePath);
  if (guide !== undefined && !PluginGuideText.safeParse(guide).success)
    return fail("incompatible_contract", pluginGuidePath);
  let bytes = 0;
  for (const [file, value] of files) {
    const length = Buffer.byteLength(value);
    bytes += length;
    if (length > pluginSourceLimits.fileBytes || bytes > maxBytes) return fail("quota_exceeded", file);
    if (file.endsWith(".json")) {
      try {
        decodePluginJson(
          value,
          z.unknown().refine((v) => boundedJson(v, 16, 8192, 256 * 1024)),
        );
      } catch {
        return fail("type_error", file);
      }
    }
  }
  let lock: ReturnType<typeof resolvePluginLock>;
  try {
    lock = resolvePluginLock(input);
  } catch (error) {
    return fail(
      error instanceof Error && error.message === "digest_mismatch" ? "digest_mismatch" : "dependency_unsupported",
      lockPath,
    );
  }
  const manifest = files.map(([path, source]) => [path, digestOf(source)]);
  try {
    const output = decodePluginJson(await compile(entry, files, lock.entries, signal, runtime), parsed, 4 * maxBytes);
    if ("diagnostic" in output) return { ok: false, diagnostic: output.diagnostic };
    const { actions, views, meta } = output;
    if (meta.tab && !views.length) return fail("incompatible_contract", entry);
    const requested = new Set<PluginAction["uses"][number]>(
      actions.flatMap((a) => [...a.uses, ...(a.optionalUses ?? [])]),
    );
    // A view with no explicit scope keeps its original contract. Never infer
    // a view grant by subtracting permissions from the other actions.
    for (const op of output.operations ?? []) {
      if (
        isPluginMeasurement(op.capability) &&
        ((op.opRef !== "width" && op.opRef !== "height") ||
          typeof op.sample !== "number" ||
          !Number.isInteger(op.sample) ||
          op.sample < 1 ||
          op.sample > 65535)
      )
        return fail("incompatible_contract", entry);
      requested.add(op.capability);
    }
    if (output.host) {
      requested.add("host.full");
      if (
        output.host.tools.some(
          (t) =>
            !validPluginModelHook(t, t.input, t.output) ||
            (t.service && (t.stream || t.input.kind !== "object" || Object.keys(t.input.properties).length > 0)) ||
            (t.stream === "items" && t.output.kind !== "array") ||
            (t.stream === "text" && t.output.kind !== "string") ||
            !acceptsPluginValue(t.output, t.sample),
        )
      )
        return fail("incompatible_contract", entry);
    }
    const viewUses = meta.viewUses ?? meta.uses;
    if (views.length) for (const cap of viewUses) requested.add(cap);
    if (
      (meta.viewUses !== undefined && !views.length) ||
      (!!views.length &&
        (!uses.safeParse(viewUses).success || viewUses.some((cap) => optionalSteps.some((step) => cap === step)))) ||
      meta.uses.some((cap) => !requested.has(cap)) ||
      meta.uses.includes("state.read") !== !!meta.state ||
      (meta.state && !Object.keys(meta.state).length)
    )
      return fail("permission_denied", entry);
    // No storage ID can be assigned to two fields, even via an implicit mapping.
    if (
      meta.stateKeys &&
      Object.entries(meta.stateKeys).some(
        ([name, id]) => !meta.state || !Object.hasOwn(meta.state, name) || Object.hasOwn(meta.state, id),
      )
    )
      return fail("state_conflict", entry);
    if ([...requested].some((cap) => !meta.uses.some((c) => c === cap))) return fail("permission_denied", entry);
    const ids = [
      ...views,
      ...actions.map((a) => a.id),
      ...(output.operations?.map((op) => op.id) ?? []),
      ...(output.host?.tools.map((t) => t.id) ?? []),
    ];
    if (new Set(ids).size !== ids.length || ids.length > 64) return fail("incompatible_contract", entry);
    const lockDigest = digestOf(
      JSON.stringify({
        sdk: digestOf(sdkDeclarations + (output.host ? typeDigest : "")),
        compiler: output.compiler,
        tools: digestOf(compilerProgram),
        target: "ES2022",
        entry,
        manifest,
        imports: output.imports,
      }),
    );
    if (!ids.length) return fail("incompatible_contract", entry);
    const script = { ...output, entry, lockDigest, digest: digestOf(JSON.stringify([lockDigest, output])) };
    return { ok: true, script, lockDigest, dependencies: lock.packages, ...(guide ? { guide } : {}) };
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (error instanceof Error && error.message === "isolation_unavailable")
      return { ok: false, diagnostic: { code: "isolation_unavailable", retry: "none" } };
    return fail(
      error instanceof Error &&
        (error.message === "quota_exceeded" ||
          error.message === "runner_timeout" ||
          error.message === "interrupted" ||
          error.message === "digest_mismatch")
        ? error.message
        : "incompatible_contract",
      entry,
    );
  }
}

// A successful type check never grants execution. The Host chooses the executor.
function selectBuild(result: Compilation, runtime: ScriptPlan["runtime"] | undefined): BuildResult {
  if (!result.ok) return result;
  if (runtime !== "quickjs-wasm-v1") return { ok: false, diagnostic: { code: "isolation_unavailable", retry: "none" } };
  const artifact = result.script;
  const path = artifact.entry;
  const program = JSON.stringify(artifact);
  if (Buffer.byteLength(program) > 4 * maxBytes)
    return { ok: false, diagnostic: { code: "quota_exceeded", retry: "edit" } };
  const { meta, views, actions } = artifact;
  const { tab, theme, provider } = meta;
  const empty = { kind: "object", properties: {} };
  const view = views.length > 0;
  const exports = [
    ...(view
      ? [
          {
            id: "open",
            export: "default",
            uses: meta.viewUses ?? meta.uses,
            optionalUses: undefined,
            input: empty,
            output: empty,
          },
        ]
      : []),
    ...actions,
  ];
  const actionDocs = Object.fromEntries(
    [...actions, ...(artifact.host?.tools ?? [])]
      .filter(({ description, examples }) => description || examples)
      .map(({ id, description, examples }) => [id, { description, examples }]),
  );
  const script: ScriptPlan = {
    runtime: "quickjs-wasm-v1",
    programDigest: digestOf(program),
    ...(meta.description ? { description: meta.description } : {}),
    ...(Object.keys(actionDocs).length ? { actionDocs } : {}),
    ...(tab || theme || provider ? { extensions: { tab, theme, provider } } : {}),
    ...(artifact.summaryOnly ? { summaryOnly: true } : {}),
    dependencies: result.dependencies,
    ...(result.guide ? { guide: result.guide } : {}),
    flagKeys: artifact.flagKeys ?? [],
    ...(meta.state ? { state: meta.state } : {}),
    ...(meta.stateKeys ? { stateKeys: meta.stateKeys } : {}),
    view,
    actions: exports.map((action) => {
      const permissions = [...action.uses, ...(action.optionalUses ?? [])];
      return PluginAction.parse({
        id: action.id,
        input: action.input,
        output: action.output,
        uses: action.uses,
        optionalUses: action.optionalUses ?? [],
        effects:
          permissions.includes("git.pr.draft") ||
          permissions.includes("git.push") ||
          permissions.includes("model.request") ||
          permissions.includes("agent.delegate")
            ? ["read", "external"]
            : permissions.includes("task.run")
              ? ["read", "native"]
              : action.uses.includes("workspace.patch.apply") || action.uses.includes("workspace.files.write")
                ? ["read", "workspaceWrite"]
                : action.uses.includes("state.write")
                  ? ["read", "localState"]
                  : ["read"],
        examples: [],
        slots: [
          ...(permissions.includes("git.pr.draft") || permissions.includes("git.push")
            ? ["workspace.panel"]
            : selectsFile(action.uses)
              ? ["selection"]
              : action.uses.includes("state.read")
                ? ["workspace.panel"]
                : ["agent.action", "cli"]),
          ...(view && action.id === "open"
            ? [
                ...(action.uses.includes("state.read") ? [] : ["workspace.panel"]),
                "palette",
                "conversation.result",
                ...(action.uses.includes("workspace.changes.read") && !selectsFile(action.uses) ? ["selection"] : []),
              ]
            : []),
        ],
        entries: [{ kind: "script", id: "private-script", path, export: action.export, requires: action.uses }],
      });
    }),
  };
  for (const { id, opRef, capability, sample } of artifact.operations ?? []) {
    script.actions.push(
      PluginAction.parse({
        id,
        input: empty,
        output: { kind: typeof sample },
        uses: [capability],
        optionalUses: [],
        effects: [PluginEffects[capability]],
        slots: ["workspace.panel"],
        entries: [{ id: "registered", kind: "toolRef", opRef, requires: [capability] }],
        examples: [{ input: {}, output: sample }],
      }),
    );
  }
  for (const tool of artifact.host?.tools ?? []) {
    script.actions.push(
      PluginAction.parse({
        id: tool.id,
        input: tool.input,
        output: tool.output,
        uses: ["host.full"],
        optionalUses: [],
        effects: ["native"],
        slots: tool.service ? [] : ["agent.action", "cli"],
        entries: [
          {
            id: "trusted-host",
            kind: "host",
            path,
            requires: ["host.full"],
            ...(tool.stream ? { stream: tool.stream } : {}),
            ...(tool.service ? { service: true } : {}),
            ...(tool.onRequest ? { onRequest: true } : {}),
            ...(tool.onEvent ? { onEvent: true } : {}),
            ...(tool.onResponse ? { onResponse: true } : {}),
            ...(tool.onUsage ? { onUsage: true } : {}),
          },
        ],
        examples: [{ input: examplePluginValue(tool.input), output: tool.sample }],
      }),
    );
  }
  return {
    ok: true,
    script,
    program,
    lockDigest: result.lockDigest,
    digest: digestOf(JSON.stringify(script)),
  };
}

export function createPortableBuilder(runtime?: ScriptPlan["runtime"]): PluginBuilder {
  const pool = new CompilerPool();
  const build: PluginBuilder = async (files, signal, scope) =>
    selectBuild(await compilePlugin(files, signal, scope ? { pool, scope } : undefined), runtime);
  build.clear = (workspace, draft) => pool.clear(workspace, draft);
  build.close = () => pool.close();
  return cachedBuilder(
    build,
    digestOf(JSON.stringify(["typescript-v1", "es2022", "6.0.3", compilerProgram, sdkDeclarations, typeDigest])),
  );
}
