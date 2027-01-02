// The private preview runs on Node. Nightly keeps the Electron supervisor
// and uses a separate signed Node for plugin children, including after patches.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveRamulusPaths } from "@ramulus/host-service/paths";
import { provideScriptRuntime } from "./plugins/launch.ts";
import { prepareSourcePlugins } from "./plugins/source-runtime.ts";

const nightly = /^\d+\.\d+\.\d+-nightly\.\d+$/.test(process.env.RAMULUS_RELEASE_VERSION ?? "");
if (!nightly || process.versions.electron)
  provideScriptRuntime(async (signal) => {
    const directory = join(resolveRamulusPaths().home, "plugin-directory.json");
    const { report, adapters } = await prepareSourcePlugins(
      nightly ? "nightly" : "desktop",
      nightly ? new Set(["bun", "providers", "github"]) : new Set(["bun"]),
      existsSync(directory) ? directory : undefined,
      undefined,
      signal,
    );
    signal.throwIfAborted();
    if (!adapters || Object.values(report.connectors).includes("unavailable") || report.directory === "unavailable")
      console.warn("[host] plugin_runtime", JSON.stringify(report));
    return adapters;
  });
await import("./main.ts");
