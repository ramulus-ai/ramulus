// Script-enabled standalone Host entry. The diagnostic path does not load main.ts,
// open a Host database or vault, bind the Host server or read workspace files.
import { provideScriptRuntime } from "./plugins/launch.ts";
import { bundledPluginRuntime } from "./plugins/plugin-node.ts";
import { nightlyConnectors, prepareSourcePlugins, sourceOptions } from "./plugins/source-runtime.ts";

const options = sourceOptions(process.argv.slice(2));
if (!options) {
  console.error(JSON.stringify({ error: "invalid_plugin_options" }));
  process.exitCode = 2;
} else {
  // An explicit list replaces the Nightly defaults. Source and private
  // builds retain their operator-selected connectors.
  const connectors = bundledPluginRuntime() && !options.connectors.size ? nightlyConnectors : options.connectors;
  const inspect = async (signal?: AbortSignal) => {
    const { report, adapters } = await prepareSourcePlugins(
      options.command,
      connectors,
      options.directory,
      options.operations,
      signal,
    );
    const incomplete =
      report.scripts !== "ready" ||
      report.directory === "unavailable" ||
      report.operations === "unavailable" ||
      Object.values(report.connectors).includes("unavailable");
    if (options.command === "doctor") {
      console.log(JSON.stringify(report));
      if (incomplete) process.exitCode = 1;
    } else if (incomplete && !signal?.aborted) console.warn("[host] plugin_runtime", JSON.stringify(report));
    return adapters;
  };
  if (options.command === "doctor") await inspect();
  else {
    provideScriptRuntime(inspect);
    process.argv.splice(2, process.argv.length - 2, ...options.forwarded);
    await import("./main.ts");
  }
}
