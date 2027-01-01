// In-process L1 hot-swap engine backed by Node 24's synchronous module.registerHooks.
// Reloads stateless HTTP/command/workspace handlers (`hotFiles`) while preserving stateful
// kernel singletons (SQLite, AgentRuntime, Terminals, Executors, Relay, active SSE streams).
import { watch } from "node:fs";
import { registerHooks } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { HostInstance } from "../host.ts";
import type { createApp as CreateAppFn } from "../server.ts";
import { buildReloadGraph, canonicalPath, classifyReload, isWatchedSourceFile, type ReloadGraph } from "./graph.ts";

const HOT_QUERY_PARAM = "ramulus_hot";

let hooksRegistered = false;
let activeHotFiles: ReadonlySet<string> = new Set();

function ensureHooksRegistered() {
  if (hooksRegistered) return;
  hooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (!context.parentURL || !resolved.url.startsWith("file:")) return resolved;
      let gen: string | null = null;
      try {
        gen = new URL(context.parentURL).searchParams.get(HOT_QUERY_PARAM);
      } catch {
        return resolved;
      }
      if (!gen) return resolved;
      const targetUrl = new URL(resolved.url);
      targetUrl.search = "";
      const fsPath = canonicalPath(fileURLToPath(targetUrl));
      if (!activeHotFiles.has(fsPath)) return resolved;
      targetUrl.searchParams.set(HOT_QUERY_PARAM, gen);
      return { ...resolved, url: targetUrl.href };
    },
  });
}

interface HotSwapResult {
  ok: boolean;
  generation: number;
  durationMs: number;
  error?: string;
}

export interface AppHotSwapper {
  swap(): Promise<HotSwapResult>;
  graph(): ReloadGraph;
}

export function createAppHotSwapper(options: {
  srcDir: string;
  host: HostInstance;
  includeRelay: boolean;
  includeAgentSocket?: boolean;
  onSwap: (apps: {
    app: ReturnType<typeof CreateAppFn>;
    relayApp: ReturnType<typeof CreateAppFn> | null;
    agentApp: ReturnType<typeof CreateAppFn> | null;
    generation: number;
  }) => void;
}): AppHotSwapper {
  ensureHooksRegistered();
  const srcDir = canonicalPath(options.srcDir);
  let generation = 0;
  let currentGraph = buildReloadGraph(srcDir);
  let queue: Promise<HotSwapResult> = Promise.resolve({ ok: true, generation: 0, durationMs: 0 });

  async function runSwap(): Promise<HotSwapResult> {
    const start = performance.now();
    const nextGen = ++generation;
    try {
      currentGraph = buildReloadGraph(srcDir);
      activeHotFiles = currentGraph.hotFiles;
      const entryUrl = new URL(pathToFileURL(currentGraph.serverEntry).href);
      entryUrl.searchParams.set(HOT_QUERY_PARAM, String(nextGen));
      const mod = (await import(entryUrl.href)) as { createApp?: typeof CreateAppFn };
      if (typeof mod.createApp !== "function") {
        throw new Error("Hot-swapped server.ts did not export createApp()");
      }
      // Do not let a partially constructed application change the live Host.
      const bindings = new Set<() => void>();
      const stageBindings = (bind: () => void) => {
        bindings.add(bind);
      };
      const nextApp = mod.createApp(options.host, { stageBindings });
      const nextRelayApp = options.includeRelay ? mod.createApp(options.host, { relay: true, stageBindings }) : null;
      const nextAgentApp = options.includeAgentSocket
        ? mod.createApp(options.host, { agentSocket: true, stageBindings })
        : null;
      options.onSwap({ app: nextApp, relayApp: nextRelayApp, agentApp: nextAgentApp, generation: nextGen });
      for (const bind of bindings) bind();
      return { ok: true, generation: nextGen, durationMs: Math.round(performance.now() - start) };
    } catch (error) {
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      return { ok: false, generation: nextGen, durationMs: Math.round(performance.now() - start), error: message };
    }
  }

  return {
    swap() {
      const next = queue.then(runSwap, runSwap);
      queue = next;
      return next;
    },
    graph: () => currentGraph,
  };
}

/**
 * Self-contained L1 watcher for managed dev Hosts (e.g. started by `pnpm dev` via supervisor).
 * Hot-swaps L1 routes in-process while keeping the exact PID, instanceId and SQLite lease intact;
 * logs a clear hint when an L2 kernel file changes.
 */
export function startSelfHotWatcher(
  srcDir: string,
  swapper: AppHotSwapper,
  options: { debounceMs?: number; log?: (line: string) => void } = {},
): () => void {
  const root = canonicalPath(srcDir);
  const debounceMs = options.debounceMs ?? 120;
  const log = options.log ?? ((line: string) => console.log(line));
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const flush = async () => {
    timer = null;
    if (closed || pending.size === 0) return;
    const files = [...pending];
    pending.clear();
    const graph = buildReloadGraph(root);
    const decision = classifyReload(files, graph);
    const labels = files.map((file) => relative(root, file)).join(", ");
    if (decision.kind === "hot") {
      const result = await swapper.swap();
      if (closed) return;
      if (result.ok) {
        log(
          `[host:hot-swap] ⚡ updated routes/commands in ${result.durationMs}ms (gen #${result.generation}) · ${labels}`,
        );
      } else {
        log(`[host:hot-swap] ✗ hot-swap failed (previous handlers kept active) · ${labels}\n${result.error ?? ""}`);
      }
      return;
    }
    log(
      `[host:hot-swap] ↻ ${labels} (${decision.reason}) requires a full Host restart — restart in Settings or run \`pnpm dev:all\` for automatic L2 restarts`,
    );
  };

  let watcher: ReturnType<typeof watch> | null = null;
  try {
    watcher = watch(root, { recursive: true }, (_event, filename) => {
      if (closed || !filename) return;
      const fullPath = canonicalPath(join(root, filename));
      if (!isWatchedSourceFile(fullPath)) return;
      pending.add(fullPath);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void flush(), debounceMs);
      timer.unref?.();
    });
    watcher.on("error", (error) => {
      if (!closed) log(`[host:hot-swap] watcher error: ${error instanceof Error ? error.message : String(error)}`);
    });
  } catch (error) {
    log(`[host:hot-swap] unable to start self watcher: ${error instanceof Error ? error.message : String(error)}`);
  }

  return () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    watcher?.close();
    watcher = null;
  };
}
