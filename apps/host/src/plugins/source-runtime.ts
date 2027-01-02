import { isAbsolute } from "node:path";
import type { HostOptions, PrivatePluginAdapters } from "../host.ts";
import { bundledPluginRuntime } from "./plugin-node.ts";
import type { PluginProbe } from "./quickjs-runner.ts";

export type PluginConnector = "github" | "magpie" | "providers" | "pi" | "bun";
export const nightlyConnectors: ReadonlySet<PluginConnector> = new Set(["bun", "providers", "github"]);
export type SourcePluginOptions = {
  command: "doctor" | "start";
  connectors: ReadonlySet<PluginConnector>;
  forwarded: string[];
  directory?: string;
  operations?: string;
};
type Report = {
  scripts: "ready" | "unavailable";
  directory?: "ready" | "unavailable";
  operations?: "ready" | "unavailable";
  failedAt?: "load" | PluginProbe;
  connectors: Partial<Record<PluginConnector, "disabled" | "unavailable" | "ready">>;
};

// The source entry owns these arguments. A misplaced or unknown option must
// never silently become a connector request or start the ordinary Host.
export function sourceOptions(args: string[]): SourcePluginOptions | undefined {
  const [command, first, ...rest] = args;
  const prefix = "--plugin-connectors=";
  if (command !== "start" && command !== "doctor") return;
  const requested = first?.startsWith(prefix) ? first.slice(prefix.length).split(",") : [];
  const remaining = requested.length ? rest : args.slice(1);
  const directoryPrefix = "--plugin-directory=";
  const directory = remaining[0]?.startsWith(directoryPrefix)
    ? remaining.shift()?.slice(directoryPrefix.length)
    : undefined;
  const opPrefix = "--plugin-operations=";
  const operations = remaining[0]?.startsWith(opPrefix) ? remaining.shift()?.slice(opPrefix.length) : undefined;
  if (
    (operations !== undefined && !isAbsolute(operations)) ||
    remaining.some((arg) => arg.startsWith("--plugin-operations")) ||
    (directory !== undefined && !isAbsolute(directory)) ||
    remaining.some((arg) => arg.startsWith("--plugin-directory"))
  )
    return;
  const forwarded = remaining;
  if ((command === "doctor" && forwarded.length) || forwarded.some((arg) => arg.startsWith("--plugin-connectors")))
    return;
  const connectors = new Set<PluginConnector>();
  for (const name of requested) {
    if (name !== "providers" && name !== "magpie" && name !== "pi" && name !== "github" && name !== "bun") return;
    if (connectors.has(name)) return;
    connectors.add(name);
  }
  // Choose exactly one review scope. The Pi delegate is qualified only for the local gateway.
  if (connectors.has("magpie") && connectors.has("providers")) return;
  if (connectors.has("pi") && !connectors.has("magpie")) return;
  return { command, connectors, forwarded, ...(directory ? { directory } : {}), ...(operations ? { operations } : {}) };
}

async function prepareReviewer(signal: AbortSignal) {
  const [{ qualifyPiReview }, { darwinPiReviewProcess }, { pluginReviewRole }] = await Promise.all([
    import("@ramulus/agents/pi-review"),
    import("./darwin-sandbox.ts"),
    import("@ramulus/core"),
  ]);
  return qualifyPiReview(darwinPiReviewProcess, pluginReviewRole, AbortSignal.any([signal, AbortSignal.timeout(6500)]));
}

// Only the source entry, explicit private builds and bundled Nightly Hosts include this graph.
// No command, environment variable, downloaded policy or plugin can supply code.
export async function prepareSourcePlugins(
  command: "doctor" | "start" | "desktop" | "nightly",
  requested: ReadonlySet<PluginConnector>,
  config?: string,
  operationsPath?: string,
  signal = new AbortController().signal,
): Promise<{ report: Report; adapters?: PrivatePluginAdapters }> {
  const report: Report = {
    scripts: "unavailable",
    failedAt: "load",
    connectors: {
      ...(requested.has("providers") ? { providers: "unavailable" as const } : {}),
      ...(requested.has("bun") ? { bun: "unavailable" as const } : {}),
      github: requested.has("github") ? "unavailable" : "disabled",
      magpie: requested.has("magpie") ? "unavailable" : "disabled",
      pi: requested.has("pi") ? "unavailable" : "disabled",
    },
  };
  const runtime = await import("./quickjs-runner.ts")
    .then(({ qualifyScriptRuntime }) =>
      qualifyScriptRuntime(AbortSignal.any([signal, AbortSignal.timeout(30_000)]), (probe) => {
        report.failedAt = probe;
      }),
    )
    .catch(() => undefined);
  if (!runtime || signal.aborted) return { report };
  report.scripts = "ready";
  delete report.failedAt;

  let drafts: HostOptions["pluginDrafts"];
  let models: HostOptions["pluginModels"];
  if (requested.has("github")) {
    drafts = await import("./github-drafts.ts").then((m) => m.createGithubDrafts).catch(() => undefined);
    if (drafts) report.connectors.github = "ready";
  }
  if (requested.has("providers")) {
    const create = await import("./engine-review.ts").then((m) => m.createEngineReviews).catch(() => undefined);
    if (create) {
      models = (vault) => create(vault);
      report.connectors.providers = "ready";
    }
  } else if (requested.has("magpie")) {
    const create = await import("./magpie-review.ts").then((m) => m.createMagpieReviews).catch(() => undefined);
    if (create) {
      const pi = requested.has("pi") ? await prepareReviewer(signal).catch(() => undefined) : undefined;
      models = (vault) => create(vault, pi);
      report.connectors.magpie = "ready";
      if (pi) report.connectors.pi = "ready";
    }
  }
  signal.throwIfAborted();
  const mode = bundledPluginRuntime() ? "nightly" : command;
  const bun = requested.has("bun")
    ? await import("./bun-runtime.ts").then((m) => m.prepareBun(mode)).catch(() => undefined)
    : undefined;
  if (requested.has("bun")) report.connectors.bun = bun ? "ready" : "unavailable";
  const source = config
    ? await import("./private-directory.ts").then((m) => m.readDirectoryConfig(config)).catch(() => undefined)
    : undefined;
  if (config) report.directory = source ? "ready" : "unavailable";
  const operations = operationsPath
    ? await import("./registered-operations.ts").then((m) => m.readOperations(operationsPath)).catch(() => undefined)
    : undefined;
  if (operationsPath) report.operations = operations ? "ready" : "unavailable";
  if (command !== "doctor") {
    const [github, sync, registry] = await Promise.all([
      import("./github-source.ts").then((m) => m.githubSource()).catch(() => undefined),
      import("./github-sync.ts").then((m) => m.githubSync()).catch(() => undefined),
      import("./registry.ts").then((m) => m.bundledRegistry).catch(() => undefined),
    ]);
    return {
      report,
      adapters: {
        pluginScripts: runtime,
        ...(drafts ? { pluginDrafts: drafts } : {}),
        ...(models ? { pluginModels: models } : {}),
        ...(bun ? { pluginBun: bun } : {}),
        ...(report.connectors.bun === "unavailable"
          ? { pluginBunRepair: mode === "desktop" || mode === "nightly" ? "desktop" : "self-managed" }
          : {}),
        ...(source ? { pluginDirectory: source } : {}),
        ...(operations ? { pluginOperations: operations } : {}),
        ...(github ? { pluginGithubSource: github } : {}),
        ...(sync ? { pluginPersonalGithub: sync } : {}),
        ...(registry ? { pluginRegistry: registry } : {}),
      },
    };
  }
  return { report };
}
