import { isAbsolute } from "node:path";
import { bundledBun, bunPrincipal, cachedBun, cacheRoot, installBun, release, verify } from "./plugins/bun-install.ts";

declare const __RAMULUS_BUNDLED_PLUGIN_RUNTIME__: boolean;
const bundled = typeof __RAMULUS_BUNDLED_PLUGIN_RUNTIME__ !== "undefined" && __RAMULUS_BUNDLED_PLUGIN_RUNTIME__;
const args = process.argv.slice(2);
const option = args[0];
const source = option === "--download" ? "download" : option?.startsWith("--import=") ? option.slice(9) : undefined;
if (args.length === 0) {
  const principal = await bunPrincipal().catch(() => null);
  let ready = false;
  try {
    if (bundled) await verify(bundledBun());
    else await cachedBun(cacheRoot());
    ready = principal !== null;
  } catch {
    // Inspection is read-only, including when the runtime needs repair.
  }
  const options = bundled ? [] : ["--download", "--import=/absolute/path"];
  console.log(JSON.stringify({ ...release, principal, ready, options }));
} else if (bundled || args.length !== 1 || !source || (option !== "--download" && !isAbsolute(source))) {
  console.error(JSON.stringify({ error: "invalid_plugin_options" }));
  process.exitCode = 2;
} else {
  const principal = await bunPrincipal().catch(() => null);
  const summary = { ...release, principal };
  try {
    if (principal === null) throw Error("isolation_unavailable");
    await installBun(cacheRoot(), source);
    console.log(JSON.stringify({ ...summary, ready: true }));
  } catch {
    console.error(JSON.stringify({ ...summary, error: "runtime_install_failed" }));
    process.exitCode = 1;
  }
}
