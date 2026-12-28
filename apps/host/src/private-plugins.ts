// Explicit source Host entry only. The diagnostic path does not load main.ts,
// open a Host database or vault, bind the Host server or read workspace files.
import { prepareSourcePlugins, sourceOptions } from "./plugins/source-runtime.ts";

const options = sourceOptions(process.argv.slice(2));
if (!options) {
  console.error(JSON.stringify({ error: "invalid_plugin_options" }));
  process.exitCode = 2;
} else {
  const report = await prepareSourcePlugins(options.command, options.connectors, options.directory, options.operations);
  const incomplete =
    report.scripts !== "ready" ||
    report.directory === "unavailable" ||
    report.operations === "unavailable" ||
    Object.values(report.connectors).includes("unavailable");
  if (options.command === "doctor") {
    console.log(JSON.stringify(report));
    if (incomplete) process.exitCode = 1;
  } else {
    if (incomplete) console.warn("[host] plugin_runtime", JSON.stringify(report));
    process.argv.splice(2, process.argv.length - 2, ...options.forwarded);
    await import("./main.ts");
  }
}
