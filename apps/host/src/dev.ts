// Entry point for `pnpm dev:host`: two-tier Host hot reload (L1 in-process hot-swap + L2 graceful restart).
import { createHostDevRunner } from "./dev/runner.ts";

const rawArgs = process.argv.slice(2);
const deferBusy = rawArgs.includes("--defer-busy") || process.env.RAMULUS_DEV_DEFER_BUSY === "1";
const ttyKeys = !rawArgs.includes("--no-tty-keys");
const pluginScripts = rawArgs.includes("--plugin-scripts");
const forwardArgs = rawArgs.filter(
  (arg) => arg !== "--defer-busy" && arg !== "--no-tty-keys" && arg !== "--plugin-scripts",
);

const runner = createHostDevRunner({
  args: forwardArgs,
  pluginScripts,
  deferBusy,
  ttyKeys,
});

const shutdown = async () => {
  await runner.stop();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await runner.start();
