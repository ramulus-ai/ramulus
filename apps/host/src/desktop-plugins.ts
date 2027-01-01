// Only the explicitly assembled local macOS app uses this entry. The
// supervisor owns argv. A failed probe leaves the ordinary Host usable.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveRamulusPaths } from "@ramulus/host-service/paths";
import { provideScriptRuntime } from "./plugins/launch.ts";
import { prepareSourcePlugins } from "./plugins/source-runtime.ts";

provideScriptRuntime(async (signal) => {
  const directory = join(resolveRamulusPaths().home, "plugin-directory.json");
  const { report, adapters } = await prepareSourcePlugins(
    "desktop",
    new Set(["bun"]),
    existsSync(directory) ? directory : undefined,
    undefined,
    signal,
  );
  signal.throwIfAborted();
  if (!adapters || !adapters.pluginBun || report.directory === "unavailable")
    console.warn("[host] plugin_runtime", JSON.stringify(report));
  return adapters;
});
await import("./main.ts");
