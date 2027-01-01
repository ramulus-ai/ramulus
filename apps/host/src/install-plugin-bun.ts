import { userInfo } from "node:os";
import { isAbsolute } from "node:path";
import { cachedBun, cacheRoot, installBun, release } from "./plugins/bun-install.ts";

const args = process.argv.slice(2);
const option = args[0];
const source = option === "--download" ? "download" : option?.startsWith("--import=") ? option.slice(9) : undefined;
const summary = { ...release, principal: userInfo().uid };
if (args.length === 0) {
  const ready = await cachedBun(cacheRoot()).then(
    () => true,
    () => false,
  );
  console.log(JSON.stringify({ ...summary, ready, options: ["--download", "--import=/absolute/path"] }));
} else if (args.length !== 1 || !source || (option !== "--download" && !isAbsolute(source))) {
  console.error(JSON.stringify({ error: "invalid_plugin_options" }));
  process.exitCode = 2;
} else {
  try {
    await installBun(cacheRoot(), source);
    console.log(JSON.stringify({ ...summary, ready: true }));
  } catch {
    console.error(JSON.stringify({ ...summary, error: "runtime_install_failed" }));
    process.exitCode = 1;
  }
}
