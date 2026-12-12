// Isolated child-process sandbox worker for MCP Router `run_code` Code Mode.
// Runs user/model JS inside a null-prototype vm context with NO fs/net/child_process/process access,
// hard 512MB V8 heap cap (--max-old-space-size=512 set by spawner), max 100 tool calls, max 8 concurrent,
// and 40KB output cap. Communicates JSON lines with the parent MCP Router over stdin/stdout.
import { createInterface } from "node:readline";
import vm from "node:vm";

const MAX_CALLS = 100;
const MAX_CONCURRENCY = 8;
const MAX_OUTPUT_BYTES = 40_000;

interface RunPayload {
  code: string;
  args: Record<string, unknown>;
  toolNames: string[];
  skillCodes?: Record<string, string>;
  timeoutMs: number;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

const pending = new Map<number, PendingCall>();
let nextCallId = 1;
let totalCalls = 0;
let activeCalls = 0;
const waitQueue: Array<() => void> = [];

function emit(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function truncate(text: string): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= MAX_OUTPUT_BYTES) return text;
  const sliced = Buffer.from(text, "utf8").subarray(0, MAX_OUTPUT_BYTES).toString("utf8");
  return `${sliced}\n…[truncated ${bytes - MAX_OUTPUT_BYTES} bytes]`;
}

function invokeTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if (totalCalls >= MAX_CALLS) {
    return Promise.reject(new Error(`run_code exceeded maximum of ${MAX_CALLS} tool calls`));
  }
  totalCalls += 1;

  const execute = () =>
    new Promise<unknown>((resolve, reject) => {
      activeCalls += 1;
      const id = nextCallId++;
      pending.set(id, {
        resolve: (val) => {
          activeCalls -= 1;
          waitQueue.shift()?.();
          resolve(val);
        },
        reject: (err) => {
          activeCalls -= 1;
          waitQueue.shift()?.();
          reject(err);
        },
      });
      emit({ type: "call", id, name, args: args && typeof args === "object" ? args : {} });
    });

  if (activeCalls < MAX_CONCURRENCY) return execute();
  return new Promise<unknown>((resolve, reject) => {
    waitQueue.push(() => {
      void execute().then(resolve, reject);
    });
  });
}

async function runScript(payload: RunPayload): Promise<void> {
  const logs: string[] = [];
  const logLine = (prefix: string, items: unknown[]) => {
    const rendered = items
      .map((item) => {
        if (typeof item === "string") return item;
        try {
          return JSON.stringify(item);
        } catch {
          return String(item);
        }
      })
      .join(" ");
    logs.push(prefix ? `[${prefix}] ${rendered}` : rendered);
  };

  const toolsTarget = Object.create(null) as Record<string, (a?: Record<string, unknown>) => Promise<unknown>>;
  for (const name of payload.toolNames) {
    const fn = (a?: Record<string, unknown>) => invokeTool(name, a ?? {});
    toolsTarget[name] = fn;
    const underscored = name.replaceAll("-", "_");
    if (underscored !== name) toolsTarget[underscored] = fn;
  }
  Object.freeze(toolsTarget);

  const skillsTarget = Object.create(null) as Record<string, (a?: Record<string, unknown>) => Promise<unknown>>;

  const sandbox = vm.createContext(
    Object.assign(Object.create(null), {
      tools: toolsTarget,
      skills: skillsTarget,
      args: payload.args ?? {},
      console: {
        log: (...items: unknown[]) => logLine("", items),
        info: (...items: unknown[]) => logLine("info", items),
        warn: (...items: unknown[]) => logLine("warn", items),
        error: (...items: unknown[]) => logLine("error", items),
        debug: (...items: unknown[]) => logLine("debug", items),
      },
      JSON,
      Math,
      Date,
      Array,
      Object,
      Map,
      Set,
      RegExp,
      Number,
      String,
      Boolean,
      Error,
      Promise,
      URL,
      URLSearchParams,
      encodeURIComponent,
      decodeURIComponent,
    }),
  );

  // Compile any Library Skills that provide a `code.js` module into `skills.<name>(args)`
  if (payload.skillCodes && typeof payload.skillCodes === "object") {
    for (const [skillName, skillSource] of Object.entries(payload.skillCodes)) {
      if (typeof skillSource !== "string" || !skillSource.trim()) continue;
      const fn = async (skillArgs: Record<string, unknown> = {}): Promise<unknown> => {
        const trimmed = skillSource.trim();
        const isExportDefault = /(?:^|\n)\s*export\s+default\b/.test(trimmed);
        const body = isExportDefault
          ? `const __fn = ${trimmed.replace(/(?:^|\n)\s*export\s+default\s+/, "")};\nreturn typeof __fn === "function" ? await __fn(args) : __fn;`
          : skillSource;
        const helperScript = new vm.Script(`(async (args) => {\n${body}\n})`, {
          filename: `skill:${skillName}/code.js`,
        });
        const compiled = helperScript.runInContext(sandbox, {
          timeout: Math.min(payload.timeoutMs, 10_000),
        }) as (a: Record<string, unknown>) => Promise<unknown>;
        return compiled(skillArgs && typeof skillArgs === "object" ? skillArgs : {});
      };
      skillsTarget[skillName] = fn;
      const underscored = skillName.replaceAll("-", "_");
      if (underscored !== skillName) skillsTarget[underscored] = fn;
    }
  }
  Object.freeze(skillsTarget);

  const wrapped = `(async () => {\n${payload.code}\n})()`;
  try {
    const script = new vm.Script(wrapped, { filename: "ramulus-run-code.js" });
    const promise = script.runInContext(sandbox, { timeout: Math.min(payload.timeoutMs, 10_000) }) as Promise<unknown>;
    const result = await promise;
    const logText = logs.length ? `${truncate(logs.join("\n"))}\n` : "";
    let resultText = "";
    if (result !== undefined) {
      resultText = typeof result === "string" ? truncate(result) : truncate(JSON.stringify(result, null, 2));
    }
    emit({ type: "done", ok: true, output: `${logText}${resultText}`.trim() });
  } catch (err) {
    const logText = logs.length ? `${truncate(logs.join("\n"))}\n` : "";
    const msg = err instanceof Error ? err.message : String(err);
    emit({ type: "done", ok: false, output: `${logText}Error: ${msg}`.trim() });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  try {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "run") {
      void runScript(msg as unknown as RunPayload).finally(() => process.exit(0));
    } else if (msg.type === "result" && typeof msg.id === "number") {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.isError) p.reject(new Error(String(msg.error ?? "MCP tool call failed")));
      else p.resolve(msg.value);
    }
  } catch (err) {
    emit({ type: "done", ok: false, output: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  }
});
