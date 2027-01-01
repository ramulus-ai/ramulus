import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  acceptsPluginValue,
  ChangedFile,
  decodePluginJson,
  PluginFrame,
  PluginPrivateState,
  PluginRunProgress,
  PluginWorkspaceOperation,
  pluginSampleChanges,
  validTestTarget,
} from "@ramulus/core";
import { z } from "zod";
import type {
  PluginScriptRuntime,
  ScriptEvent,
  SelectedFile,
  WorkspaceTreeSnapshot,
} from "../application/plugins/scripts.ts";
import { ScriptBudgetError, StagedTestError, selectsFile, syntheticFile } from "../application/plugins/scripts.ts";
import { checkDarwinSandbox, darwinPluginProcess, packageMetadata } from "./darwin-sandbox.ts";
import { compilePlugin, readScriptArtifact, type ScriptArtifact } from "./portable-builder.ts";
import { quickJsProgram, realmSetup, runtimeSdk } from "./quickjs-program.ts";
import { allowsStagedSource, safePluginText } from "./source-policy.ts";

const expected = "105c3bed22d457e43e3d1c3c1c6959fda62a8fe06f0fc8a985303c3a2be72232";
const requireModule = createRequire(import.meta.url);
// Guest imports target the in-memory SDK. Encode the specifier just as for
// plugin entries so the Host bundle carries no external SDK import.
const guestSdk = JSON.stringify("ramulus");
let running = 0;
function interrupted(signal: unknown) {
  return signal === "SIGTERM" || signal === "SIGINT" || signal === "SIGHUP";
}

function launch(request: object, signal: AbortSignal, progress?: (value: PluginRunProgress) => void) {
  const core = requireModule.resolve("quickjs-emscripten-core");
  const variant = requireModule.resolve("@jitl/quickjs-wasmfile-release-sync");
  const wasm = requireModule.resolve("@jitl/quickjs-wasmfile-release-sync/wasm");
  const ffi = createRequire(core).resolve("@jitl/quickjs-ffi-types");
  const ffiLink = join(dirname(dirname(dirname(core))), "@jitl", "quickjs-ffi-types");
  const files = [
    core,
    variant,
    ffi,
    wasm,
    packageMetadata(core),
    packageMetadata(variant),
    packageMetadata(ffi),
    join(dirname(variant), "emscripten-module.mjs"),
    join(dirname(variant), "ffi.mjs"),
  ];
  const encoded = JSON.stringify(request);
  let closed: Promise<void> | undefined;
  const result = new Promise<string>((resolve, reject) => {
    const args = [
      "--max-old-space-size=64",
      "--permission",
      "--disable-proto=throw",
      "--disallow-code-generation-from-strings",
      `--allow-fs-read=${dirname(core)}`,
      `--allow-fs-read=${dirname(dirname(variant))}`,
      `--allow-fs-read=${dirname(dirname(ffi))}`,
      `--allow-fs-read=${ffiLink}`,
      "--input-type=commonjs",
      "-e",
      quickJsProgram,
      core,
      variant,
      wasm,
      ffi,
    ];
    const launch = darwinPluginProcess(args, [...files, ffiLink]);
    const child = execFile(
      launch.executable,
      launch.args,
      {
        cwd: launch.cwd,
        signal,
        timeout: 10000,
        maxBuffer: 256 * 1024,
        killSignal: "SIGKILL",
        env: launch.env,
        windowsHide: true,
      },
      (error, stdout) => {
        if (!error) return resolve(stdout);
        if (signal.aborted) return reject(signal.reason);
        if (error.code === 10 || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
          return reject(new ScriptBudgetError("quota_exceeded"));
        if (error.code === 8) return reject(new ScriptBudgetError("runner_timeout"));
        if (interrupted(error.signal)) return reject(new Error("interrupted"));
        if (error.killed) return reject(new Error("runner_timeout"));
        // A failed integrity probe or an unavailable launcher affects the
        // executor. It says nothing about the health of this plugin version.
        if (error.code === 7 || error.signal === "SIGSEGV" || error.signal === "SIGABRT")
          return reject(new Error("health_failed"));
        return reject(new Error("isolation_unavailable"));
      },
    );
    // execFile can report abort before the kernel has reaped the guest.
    // Keep both the process budget and the instance reserved through close.
    closed = new Promise<void>((done) => child.once("close", () => done()));
    if (progress) {
      let pending = "";
      child.stderr?.on("data", (chunk) => {
        if (signal.aborted) return;
        const lines = (pending + String(chunk)).split("\n");
        pending = lines.pop()?.slice(0, 64) ?? "";
        for (const line of lines) {
          const fields = /^progress (-?\d{1,7}) (-?\d{1,7})$/.exec(line);
          if (!fields) continue;
          const value = PluginRunProgress.safeParse({
            phase: "running",
            ...(fields[1] === "-1" ? {} : { completed: Number(fields[1]) }),
            ...(fields[2] === "-1" ? {} : { total: Number(fields[2]) }),
          });
          if (value.success) progress(value.data);
        }
      });
    }
    child.stdin?.on("error", () => {
      child.kill("SIGKILL");
      reject(signal.aborted ? signal.reason : new Error("interrupted"));
    });
    child.stdin?.end(encoded);
  });
  return result.finally(() => closed);
}

const flagsSchema = z
  .record(z.string().regex(/^[a-z][A-Za-z0-9-]{0,47}$/), z.boolean())
  .refine((v) => Object.keys(v).length <= 64);

async function evaluate(
  script: ScriptArtifact,
  actionId: string,
  input: unknown,
  signal: AbortSignal,
  files: readonly ChangedFile[],
  flags: Record<string, boolean>,
  event?: ScriptEvent,
  progress?: (value: PluginRunProgress) => void,
  selection?: SelectedFile,
  selectedFiles?: readonly SelectedFile[],
  tree?: WorkspaceTreeSnapshot,
  state?: PluginPrivateState,
  requestHook = false,
) {
  if (running >= 4) throw new Error("quota_exceeded");
  signal.throwIfAborted();
  const action = script.actions.find((a) => a.id === actionId);
  const open = actionId === "open" && script.views.includes("open");
  if (!open && !action) throw new Error("not_found");
  if (action && !acceptsPluginValue(action.input, input)) throw new Error("invalid_input");
  const preferences = open ? flagsSchema.parse(flags) : {};
  const grants = action?.uses ?? script.meta.viewUses ?? script.meta.uses;
  const permitted = grants.includes("workspace.changes.read");
  const treeRead = grants.includes("workspace.directory.read");
  const propose = grants.includes("workspace.patch.propose");
  const workspaceWrite = grants.includes("workspace.files.write");
  const selected = selectedFiles ?? (selection ? [selection] : undefined);
  if (
    selectsFile(grants) &&
    (!selected?.length ||
      selected.some(
        (file) =>
          grants.includes("workspace.files.read") !== (file.text !== undefined) ||
          grants.includes("workspace.diff.read") !== (file.diff !== undefined),
      ))
  )
    throw Error("permission_denied");
  const data = {
    state: grants.includes("state.read") ? PluginPrivateState.parse(state ?? script.meta.state) : null,
    write: grants.includes("state.write"),
    view: open,
    preferences,
    propose,
    workspaceWrite,
    selected: selectsFile(grants) ? selection : null,
    selectedFiles: selectsFile(grants) ? (selected ?? null) : null,
    tree: treeRead ? (tree ?? null) : null,
    files: permitted
      ? z
          .array(ChangedFile.omit({ untracked: true }))
          .max(1000)
          .parse(files)
      : null,
  };
  const quoted = (value: unknown) => `JSON.parse(${JSON.stringify(JSON.stringify(value))})`;
  const start = `import * as plugin from ${JSON.stringify(script.entry)};
    import {render} from ${guestSdk};
    const input=${quoted(input)};
    const result=await render(${action ? `ctx=>plugin[${JSON.stringify(action.export)}].run(ctx,input)` : "plugin.default"},${quoted(data)},${quoted(event ?? null)});
    globalThis.__out=JSON.stringify(result);`;
  running++;
  try {
    const raw = await launch(
      {
        requestHook,
        entry: script.entry,
        modules: script.modules,
        imports: script.imports,
        expected,
        setup: realmSetup,
        sdk: runtimeSdk,
        start,
      },
      signal,
      progress,
    );
    signal.throwIfAborted();
    const {
      value,
      flags: next,
      replacement,
      writes,
      workspacePlan,
    } = decodePluginJson(
      raw,
      z.strictObject({
        value: z.unknown(),
        flags: flagsSchema,
        writes: PluginPrivateState.optional(),
        replacement: z.string().max(65536).optional(),
        workspacePlan: z.array(PluginWorkspaceOperation).max(64).optional(),
      }),
    );
    if (replacement !== undefined && (!propose || !safePluginText(replacement))) throw Error("permission_denied");
    const allowedState = data.state;
    if (
      writes &&
      (!data.write ||
        !allowedState ||
        (open && !event) ||
        Object.entries(writes).some(
          ([key, value]) => !Object.hasOwn(allowedState, key) || typeof value !== typeof allowedState[key],
        ))
    )
      throw Error("permission_denied");
    if (workspacePlan && !workspaceWrite) throw Error("permission_denied");
    const suggestion = {
      ...(replacement === undefined ? {} : { replacement }),
      ...(writes ? { writes } : {}),
      ...(workspacePlan ? { workspacePlan } : {}),
    };
    if (action) {
      if (!acceptsPluginValue(action.output, value)) throw new Error("invalid_output");
      return { kind: "result", value, ...suggestion } as const;
    }
    const frame = PluginFrame.parse({ protocol: 1, instance: "sample", generation: 1, revision: 1, root: value });
    return {
      kind: "view",
      ...suggestion,
      frame,
      root: frame.root,
      expected: JSON.stringify(value),
      flags: next,
    } as const;
  } finally {
    running--;
  }
}

/** Portable qualification tests pass only fixed synthetic data. */
export function evaluatePluginSample(
  script: ScriptArtifact,
  actionId: string,
  input: unknown,
  signal: AbortSignal,
  progress?: (value: PluginRunProgress) => void,
) {
  const flags = actionId === "open" && script.views.includes("open") ? flagsSchema.parse(input) : {};
  const uses = script.actions.find((a) => a.id === actionId)?.uses ?? script.meta.viewUses ?? script.meta.uses;
  const selected = syntheticFile(uses);
  return evaluate(
    script,
    actionId,
    input,
    signal,
    pluginSampleChanges,
    flags,
    undefined,
    progress,
    selected,
    [selected],
    uses.includes("workspace.directory.read")
      ? { files: ["src/index.ts", "src/summary.test.ts"], truncated: false, digest: "plugin-sample-tree-v1" }
      : undefined,
  );
}

/** Restricted standalone qualification target. No guest, client, environment
 * variable or market policy can enable this adapter or name a launcher. */
export function supportsDarwinRuntime() {
  return (
    process.platform === "darwin" &&
    !process.versions.electron &&
    process.arch === "arm64" &&
    process.versions.node === "24.22.2" &&
    release() === "27.3.0"
  );
}

export async function verifyLauncher(signal: AbortSignal) {
  if (!supportsDarwinRuntime()) throw Error("isolation_unavailable");
  signal.throwIfAborted();
  try {
    await promisify(execFile)(
      "/usr/bin/codesign",
      [
        "--verify",
        "--strict",
        '-R=anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "HX7739G8FX"',
        process.execPath,
      ],
      // Use the same signature deadline on cold qualification and on every
      // launch. A busy machine can spend several seconds reading signed pages.
      { env: {}, cwd: "/", signal, timeout: 6000, killSignal: "SIGKILL", maxBuffer: 8192 },
    );
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && "signal" in error && interrupted(error.signal)) throw Error("interrupted");
    if (error instanceof Error && "killed" in error && error.killed) throw Error("runner_timeout");
    throw Error("isolation_unavailable");
  }
  signal.throwIfAborted();
}

// Only the operator-selected virtual modules and a trusted entry enter the
// compiler. The guest has no filesystem, project configuration or package manager.
const isolatedTest: NonNullable<PluginScriptRuntime["runTest"]> = async (
  { subject, test, helpers = [] },
  signal,
  beforeRun,
) => {
  const files = [subject, test, ...helpers];
  if (
    !validTestTarget(subject.path, { test: test.path, helpers: helpers.map((f) => f.path) }) ||
    files.some((f) => !allowsStagedSource(f.path) || !safePluginText(f.text))
  )
    throw Error("permission_denied");
  await verifyLauncher(signal).catch(() => {
    signal.throwIfAborted();
    throw new StagedTestError("isolation");
  });
  const local = (path: string) => `pair/${path.slice(path.lastIndexOf("/") + 1)}`;
  const file = local(subject.path),
    spec = local(test.path);
  const entry = [
    `import { defineAction, schema } from ${guestSdk};`,
    `import ${JSON.stringify(`./${file}`)};`,
    `import { test } from ${JSON.stringify(`./${spec}`)};`,
    'export const meta={title:"Staged test",uses:[]};',
    'export const verify=defineAction({id:"verify",uses:[],input:schema.object({}),output:schema.boolean(),async run(){return await test();}});',
  ].join("\n");
  const built = await compilePlugin(
    new Map([["plugin.ts", entry], ...files.map((f) => [local(f.path), f.text] as const)]),
    signal,
  );
  if (!built.ok) {
    const code = built.diagnostic.code;
    if (code === "type_error") throw new StagedTestError("compile");
    if (code === "dependency_unsupported") throw new StagedTestError("dependencies");
    if (code === "runner_timeout") throw new StagedTestError("timeout");
    if (code === "isolation_unavailable") throw new StagedTestError("isolation");
    throw Error("incompatible_contract");
  }
  if (
    !built.script ||
    built.script.modules.length !== files.length + 1 ||
    built.script.meta.uses.length ||
    built.script.actions.length !== 1
  )
    throw Error("incompatible_contract");
  const graph = new Map(built.script.imports);
  const allowed = new Set([file, ...helpers.map((f) => local(f.path))]);
  if (graph.size !== files.length + 1 || !graph.get(spec)?.some(([, path]) => path === file))
    throw new StagedTestError("dependencies");
  // Each extra module must be reachable from the test. No SDK, entry point
  // or implicit file can be imported from the project under test.
  const seen = new Set<string>();
  const visit = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    const edges = graph.get(path);
    if (!edges) throw new StagedTestError("dependencies");
    for (const [from, to] of edges) {
      if (!allowed.has(to) || !/^\.\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(from))
        throw new StagedTestError("dependencies");
      visit(to);
    }
  };
  visit(spec);
  if (seen.size !== files.length) throw new StagedTestError("dependencies");
  signal.throwIfAborted();
  beforeRun();
  const result = await evaluate(built.script, "verify", {}, signal, [], {});
  if (result.kind !== "result" || typeof result.value !== "boolean") throw Error("invalid_output");
  return result.value;
};

/** Only the opt-in source launcher calls this. Qualify with fixed data,
 * before enabling any connectors. Keep the per-run signature check too. */
export type PluginProbe = "platform" | "signature" | "sandbox" | "compiler" | "guest";

export async function qualifyDarwinScriptRuntime(
  signal: AbortSignal,
  stage?: (probe: PluginProbe) => void,
): Promise<PluginScriptRuntime | undefined> {
  try {
    stage?.("platform");
    if (!supportsDarwinRuntime()) return;
    stage?.("signature");
    await verifyLauncher(signal);
    stage?.("sandbox");
    await checkDarwinSandbox(signal);
    stage?.("compiler");
    // Exercise the actual virtual SDK and compiler, including the pinned
    // TypeScript digest, without looking at any user project or configuration.
    const sample = await compilePlugin(
      new Map([
        [
          "plugin.ts",
          `
      import {defineAction,schema} from ${guestSdk};
      export const meta = {title:"Probe",uses:[]};
      export const probe = defineAction({
        id:"probe",input:schema.object({}),output:schema.boolean(),uses:[],
        async run(){const ready:boolean=true;return ready}
      });
    `,
        ],
      ]),
      signal,
    );
    if (!sample.ok || !sample.script || sample.script.actions[0]?.id !== "probe") return;
    stage?.("guest");
    const entry = "check.ts";
    const probe = await launch(
      {
        entry,
        expected,
        setup: realmSetup,
        sdk: runtimeSdk,
        modules: [
          [
            entry,
            'export const ready = ["process","require","fetch","WebAssembly","Function","eval","Date"].every(k=>typeof globalThis[k]==="undefined");',
          ],
        ],
        imports: [[entry, []]],
        start: `import { ready } from "check.ts"; import { defineAction } from ${guestSdk}; globalThis.__out = ready && typeof defineAction === "function" ? "ready" : "unavailable";`,
      },
      signal,
    );
    if (probe !== "ready" || signal.aborted) return;
    const result = await evaluatePluginSample(sample.script, "probe", {}, signal);
    if (result.kind !== "result" || result.value !== true || signal.aborted) return;
    return createDarwinScriptRuntime();
  } catch {
    // Keep the built-in ranking available even after damaged tools or an OS update.
    return undefined;
  }
}

export function createDarwinScriptRuntime(): PluginScriptRuntime {
  if (!supportsDarwinRuntime()) throw Error("isolation_unavailable");
  return {
    runtime: "quickjs-wasm-v1",
    stagedModules: true,
    runTest: isolatedTest,
    async execute({
      program,
      action,
      input,
      signal,
      files,
      flags,
      event,
      progress,
      selection,
      selectedFiles,
      tree,
      state,
      requestHook,
    }) {
      signal.throwIfAborted();
      const script = readScriptArtifact(program);
      const entry = action.entries[0];
      const view = action.id === "open" && script.views.includes("open");
      const named = script.actions.find((item) => item.id === action.id);
      if (
        entry?.kind !== "script" ||
        entry.path !== script.entry ||
        entry.export !== (view ? "default" : named?.export) ||
        JSON.stringify(action.uses) !==
          JSON.stringify(view ? (script.meta.viewUses ?? script.meta.uses) : named?.uses) ||
        JSON.stringify(action.optionalUses) !== JSON.stringify(view ? [] : (named?.optionalUses ?? [])) ||
        !acceptsPluginValue(action.input, input) ||
        (!view && event)
      )
        throw Error("incompatible_contract");
      await verifyLauncher(signal);
      return evaluate(
        script,
        action.id,
        input,
        signal,
        files,
        flags,
        event,
        progress,
        selection,
        selectedFiles,
        tree,
        state,
        requestHook,
      );
    },
  };
}
