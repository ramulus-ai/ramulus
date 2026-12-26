import { matchesGlob } from "node:path";
import { CodemodeSandbox, type CodemodeStoreWrites, parseCodemodeSource } from "@earendil-works/pi-codemode";
import {
  codemodeSection,
  DISCOVERY_GLOBALS,
  type DiscoveryCatalog,
  type DiscoveryNamespace,
  type DiscoveryTool,
  discover,
} from "@earendil-works/pi-codemode/discovery";
import type { FileDiff, NestedToolCall } from "@ramulus/core";
import {
  type BuiltinToolResult,
  engineToolKind,
  engineToolTitle,
  isToolParallelSafe,
  truncateToolText,
} from "./tools.ts";
import type { EngineAdapterOptions, EngineImagePart, EngineMessage, EngineToolDefinition } from "./types.ts";

const CODEMODE: EngineToolDefinition = {
  name: "codemode",
  description:
    "Run an async JavaScript body. Await tools.read({path:'file.txt'}) or other tools. Get signatures with await api('read') or await api({query:'search'}). Use Promise.all for independent reads. Filter before return, text() or image(). store(key,value) and load(key) share JSON. await storedKeys() lists prior keys. Delete with store(key,undefined). No Node, network or filesystem globals. Await every call. Failed calls throw and completed changes persist.",
  inputSchema: {
    type: "object",
    properties: { code: { type: "string", description: "JavaScript with top-level await and return, without fences" } },
    required: ["code"],
    additionalProperties: false,
  },
};

const SESSION_TOOLS = new Set(["ask_user", "spawn_subagent", "update_plan", "load_skill"]);
const PI_NAMES = new Map([
  ["read_file", "read"],
  ["write_file", "write"],
  ["edit_file", "edit"],
  ["run_command", "bash"],
  ["list_files", "ls"],
  ["glob_files", "find"],
  ["grep_search", "grep"],
]);

export function toolSurface(
  definitions: EngineToolDefinition[],
  mode: EngineAdapterOptions["toolMode"],
  profile?: { defaultTools: string[] | undefined; codemodeInlineBudget: number },
) {
  const defaults = profile?.defaultTools;
  const selected = definitions.filter(({ name }) => {
    const alias = PI_NAMES.get(name);
    if (!defaults || SESSION_TOOLS.has(name) || name.startsWith("pi__")) return true;
    if (name.startsWith("mcp__") && !defaults.some((pattern) => pattern.startsWith("mcp__"))) return true;
    if (name === "read_image" && defaults.includes("read")) return true;
    return defaults.some((pattern) => matchesGlob(name, pattern) || (alias && matchesGlob(alias, pattern)));
  });
  if (mode === "direct") return { direct: selected, nested: [], prompt: "" };
  const section = codemodeSection(toolCatalog(selected, false), profile?.codemodeInlineBudget ?? 0, new Set(["read"]));
  return {
    direct: [CODEMODE],
    nested: selected,
    prompt: [
      "## codemode",
      "Use await tools.<name>(args) inside codemode. Tool results are text unless structured. Use image() for returned image blocks. MCP tools return { content, structuredContent, isError }.",
      section,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

const piAliases: Record<string, string> = {
  read: "Read unnumbered text or an image block. Optional offset (1-based) and limit select lines.",
  write: "Write text to a file.",
  edit: "Replace exact text using oldText and newText or edits.",
  bash: "Run a shell command and return { output, exit_code }.",
  ls: "List directory entries.",
  find: "Find files with a glob pattern.",
  grep: "Search with a regular expression or literal pattern.",
};

function aliasDefinition(name: string, original: EngineToolDefinition): DiscoveryTool {
  const str = { type: "string" };
  const num = { type: "integer" };
  const bool = { type: "boolean" };
  const edit = { oldText: str, newText: str };
  const fields: Record<string, Record<string, unknown>> = {
    read: { path: str, offset: num, limit: num },
    write: { path: str, content: str },
    edit: {
      path: str,
      ...edit,
      edits: { type: "array", items: { type: "object", properties: edit, required: ["oldText", "newText"] } },
    },
    bash: { command: str, timeout: num },
    ls: { path: str, limit: num },
    find: { pattern: str, path: str, limit: num },
    grep: { pattern: str, path: str, glob: str, ignoreCase: bool, literal: bool, context: num, limit: num },
  };
  const required = name === "grep" ? ["pattern"] : original.inputSchema.required;
  return {
    name,
    description: piAliases[name] ?? original.description,
    inputSchema: { type: "object", properties: fields[name], required },
  };
}

function toolCatalog(tools: EngineToolDefinition[], includeOriginals = true): DiscoveryCatalog {
  const namespaces = new Map<string, DiscoveryNamespace>();
  const entries = tools.flatMap<DiscoveryTool>(({ namespace, ...tool }) => {
    const alias = PI_NAMES.get(tool.name);
    if (alias) return [aliasDefinition(alias, tool), ...(includeOriginals ? [tool] : [])];
    const group = namespace ?? (tool.name.startsWith("pi__") ? { name: "pi" } : undefined);
    if (!group) return tool;
    namespaces.set(group.name, group);
    return { ...tool, namespace: group.name };
  });
  return { tools: entries, namespaces: [...namespaces.values()] };
}

function piArguments(name: string, args: Record<string, unknown>): Record<string, unknown> {
  switch (name) {
    case "read": {
      if (
        [args.offset, args.limit].some(
          (value) => value !== undefined && (!Number.isSafeInteger(value) || Number(value) < 1),
        )
      )
        throw new Error("read offset and limit must be positive integers.");
      const start = typeof args.offset === "number" ? args.offset : 1;
      return {
        path: args.path,
        start_line: start,
        ...(typeof args.limit === "number" ? { end_line: start + args.limit - 1 } : {}),
      };
    }
    case "edit": {
      const edits = Array.isArray(args.edits) ? args.edits : [args];
      if (!edits.length || edits.some((edit) => typeof edit?.oldText !== "string" || typeof edit.newText !== "string"))
        throw new Error("edit requires oldText and newText for every replacement.");
      return { path: args.path, edits: edits.map((edit) => ({ old_text: edit.oldText, new_text: edit.newText })) };
    }
    case "bash":
      return { command: args.command, timeout_sec: args.timeout };
    case "ls":
      return { path: args.path, max_entries: args.limit };
    case "find":
      return { path: args.path, pattern: args.pattern, max_results: args.limit };
    case "grep":
      return {
        path: args.path,
        query: args.pattern,
        regex: !args.literal,
        case_sensitive: !args.ignoreCase,
        glob: args.glob,
        context_lines: args.context,
        max_results: args.limit,
      };
    default:
      return args;
  }
}

interface CodeExecution {
  callId: string;
  signal: AbortSignal;
  tools: EngineToolDefinition[];
  store: Record<string, unknown>;
  durable?: boolean;
  run: (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    nestedCallId: string,
  ) => Promise<BuiltinToolResult>;
  update: (calls: NestedToolCall[]) => void;
}

function applyCodeState(store: Record<string, unknown>, writes: CodemodeStoreWrites, durable: boolean) {
  if (!writes.set || typeof writes.set !== "object" || Array.isArray(writes.set) || !Array.isArray(writes.delete))
    throw Error("Invalid Code Mode state.");
  const keys = [...Object.keys(writes.set), ...writes.delete];
  if (!keys.length) return;
  if (keys.length > 256 || keys.some((key) => typeof key !== "string" || key.length > 256 || key === "__proto__"))
    throw Error("Use up to 256 changes with keys of at most 256 characters.");
  const next = Object.assign(Object.create(null), store);
  for (const key of writes.delete) delete next[key];
  Object.assign(next, writes.set);
  if (Object.keys(next).length > 128)
    throw Error("Store full. Delete keys with store(key, undefined) to stay within 128 keys.");
  if (durable && Buffer.byteLength(JSON.stringify(next)) > 65_536)
    throw Error("Persistent Code Mode state exceeds 64 KiB. Store smaller summaries.");
  for (const key of writes.delete) delete store[key];
  Object.assign(store, writes.set);
  return writes;
}

export function restoreCodeState(messages: readonly EngineMessage[]) {
  const store = Object.create(null) as Record<string, unknown>;
  for (const message of messages) {
    if (!("codeState" in message) || !message.codeState) continue;
    if (message.role === "user" ? !message.isCompactionSummary : message.name !== "codemode" || message.isError)
      continue;
    try {
      applyCodeState(store, message.codeState, true);
    } catch {
      for (const key of Object.keys(store)) delete store[key];
    }
  }
  return store;
}

export function withoutCodeState(message: EngineMessage): EngineMessage {
  if (!("codeState" in message)) return message;
  const { codeState, ...visible } = message;
  return visible;
}

export function toolError(output: string): BuiltinToolResult {
  return { output, isError: true, diffs: null, locations: [], exitCode: null };
}

export async function runCodeMode(source: unknown, context: CodeExecution): Promise<BuiltinToolResult> {
  if (typeof source !== "string" || source.length > 64_000)
    return toolError("Expected code as a string up to 64000 characters.");
  let parsed: ReturnType<typeof parseCodemodeSource>;
  try {
    parsed = parseCodemodeSource(source);
  } catch (error) {
    return toolError(String(error));
  }
  const calls: NestedToolCall[] = [];
  const diffs: FileDiff[] = [];
  const pending: Promise<unknown>[] = [];
  let finished = false;
  let discoveries = 0;
  let attempts = 0;
  const publish = () => {
    if (!finished) context.update(calls.map((call) => ({ ...call })));
  };
  let barrier = Promise.resolve();
  let reads: Promise<void>[] = [];
  function schedule(tool: EngineToolDefinition, name: string, raw: unknown, signal: AbortSignal) {
    if (++attempts > 64) throw new Error("Maximum of 64 nested calls per script reached.");
    if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw)))
      throw new Error("Expected tool arguments as an object.");
    const args = piArguments(name, (raw ?? {}) as Record<string, unknown>);
    if (name === "read" && typeof args.path === "string" && /\.(png|jpe?g|gif|webp)$/i.test(args.path)) {
      tool = context.tools.find((entry) => entry.name === "read_image") ?? tool;
    }
    const entry: NestedToolCall = {
      id: `${context.callId}/${calls.length + 1}`,
      name,
      toolKind: engineToolKind(tool.name),
      summary: engineToolTitle(tool.name, args).slice(0, 200),
      status: "running",
    };
    calls.push(entry);
    publish();
    const parallel = isToolParallelSafe(tool.name);
    const ready = parallel ? barrier : Promise.all([barrier, ...reads]);
    const attempt = ready.then(async () => {
      const start = performance.now();
      try {
        signal.throwIfAborted();
        const result = await context.run(tool.name, args, signal, entry.id);
        if (finished) return;
        entry.locations = result.locations;
        if (result.diffs) diffs.push(...result.diffs);
        if (signal.aborted && result.isError) throw new Error("Tool call interrupted.");
        if (result.isError && !(name === "bash" && result.exitCode !== null)) throw new Error(result.output);
        entry.status = "completed";
        if (name === "bash") return { output: result.output, exit_code: result.exitCode };
        if (name === "read") {
          const image = result.images?.[0];
          if (image) return { type: "image", data: image.base64, mimeType: image.mimeType, note: result.output };
          return result.output.replace(/^\d+: /gm, "");
        }
        if (result.structuredContent !== undefined) return result.structuredContent;
        if (result.images?.length)
          return result.images.map((part) => ({ type: "image", data: part.base64, mimeType: part.mimeType }));
        return result.output;
      } catch (error) {
        entry.status = signal.aborted ? "cancelled" : "failed";
        entry.error = (error instanceof Error ? error.message : String(error)).slice(0, 500);
        throw error;
      } finally {
        entry.durationMs = Math.round(performance.now() - start);
        publish();
      }
    });
    const settled = attempt.then(
      () => {},
      () => {},
    );
    pending.push(settled);
    if (parallel) reads.push(settled);
    if (!parallel || reads.length === 4) {
      barrier = Promise.all([settled, ...reads]).then(() => {});
      reads = [];
    }
    return attempt;
  }

  const catalog = toolCatalog(context.tools);
  const compact = { ...catalog, tools: catalog.tools.filter((tool) => !PI_NAMES.has(tool.name)) };
  const sandbox = new CodemodeSandbox({
    memoryLimitBytes: 32 * 1024 * 1024,
    timeoutMs: Math.min(parsed.options.timeoutMs ?? 120_000, 300_000),
    tools: catalog.tools.map(({ name, description }) => ({
      name,
      description: description ?? "",
      execute: (args, { signal }) => {
        const tool = context.tools.find((entry) => entry.name === name || PI_NAMES.get(entry.name) === name);
        if (!tool) throw new Error("Tool is unavailable.");
        return schedule(tool, name, args, signal);
      },
    })),
    globals: ([...DISCOVERY_GLOBALS, "storedKeys"] as const).map((name) => ({
      name,
      spread: true,
      execute: (args) => {
        if (++discoveries > 64) throw new Error("Maximum of 64 discovery calls per script reached.");
        if (name === "storedKeys") return Object.keys(context.store);
        const params = args as unknown[];
        const explicit = params.flat().some((param) => typeof param === "string" && PI_NAMES.has(param));
        return discover(explicit ? catalog : compact, name, params);
      },
    })),
  });
  const start = performance.now();
  try {
    const result = await sandbox.execute(parsed.code, { signal: context.signal, store: context.store });
    const interrupted = result.calls.some((call) => call.status === "cancelled");
    if (interrupted && calls.some((call) => call.status === "running")) {
      let timeout: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(pending),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, 250);
        }),
      ]);
      clearTimeout(timeout);
    }
    finished = true;
    const nestedCalls = calls.map((call) =>
      call.status === "running"
        ? { ...call, status: "cancelled" as const, error: "Tool still pending at cancellation. Outcome unknown." }
        : { ...call },
    );
    let error = !result.ok
      ? result.error.message
      : interrupted
        ? "Pending calls were cancelled. Await every tool call."
        : undefined;
    const lines: string[] = [];
    const images: EngineImagePart[] = [];
    for (const item of result.output) {
      if (item.type === "text") lines.push(item.text);
      else if (
        images.length < 4 &&
        item.data.length <= 7_000_000 &&
        ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(item.mimeType)
      ) {
        images.push({ mimeType: item.mimeType as EngineImagePart["mimeType"], base64: item.data });
      } else lines.push("[Image omitted due to size, count or format.]");
    }
    let codeState: CodemodeStoreWrites | undefined;
    if (result.ok && !interrupted) {
      try {
        context.signal.throwIfAborted();
        if (result.value !== undefined)
          lines.push(typeof result.value === "string" ? result.value : JSON.stringify(result.value));
        codeState = applyCodeState(context.store, result.storeWrites, !!context.durable);
      } catch (reason) {
        error = String(reason);
      }
    }
    const header = `Script ${error === undefined ? "completed" : "failed"}\nWall time ${((performance.now() - start) / 1000).toFixed(2)} seconds\nOutput:`;
    if (interrupted) lines.push("Some operations may have taken effect. Verify their state before retrying.");
    const output = truncateToolText(lines.join("\n"), Math.min(32000, (parsed.options.maxOutputTokens ?? 8000) * 4));
    return {
      output: [header, output, error === undefined ? "" : `Script error: ${error.slice(0, 2000)}`]
        .filter(Boolean)
        .join("\n"),
      isError: error !== undefined,
      ...(context.durable && codeState ? { codeState } : {}),
      nestedCalls,
      images,
      diffs: diffs.length ? diffs : null,
      exitCode: null,
      locations: nestedCalls.flatMap((call) => call.locations ?? []),
    };
  } finally {
    await sandbox.close();
  }
}
