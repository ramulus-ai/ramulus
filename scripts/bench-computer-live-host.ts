/** Child process only. The parent supplies a new HOME and no inherited credentials. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createHost, type HostOptions } from "../apps/host/src/host.ts";
import { createApp } from "../apps/host/src/server.ts";
import { createHostClient, type HostClient } from "../packages/client/src/host-client.ts";
import { openDriver, target } from "./bench-computer-live-target.ts";

const { getRequestListener } = createRequire(new URL("../apps/host/package.json", import.meta.url))(
  "@hono/node-server",
);
const ip = "127.0.0.1";
// Host startup and teardown budgets are separate from the observed trial clock.
export const setupMs = 20000;
export const cleanupMs = 5000;
export const deadline = Symbol("deadline");

export async function until(signal: AbortSignal, check: () => boolean) {
  while (!check()) {
    if (signal.aborted) throw deadline;
    await sleep(2);
  }
}

export type BenchHost = { client: HostClient; driver: Awaited<ReturnType<typeof openDriver>>; baseUrl: string };
export async function withHost<T>(
  home: string,
  adapters: HostOptions["adapters"],
  run: (context: BenchHost) => Promise<T>,
  computerLiveAdapterFactory?: HostOptions["computerLiveAdapterFactory"],
) {
  const driver = await openDriver();
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: ip,
      port: 0,
      webDist: null,
      hostName: "Bench",
    },
    {
      adapters,
      runtime: { shutdownCancelTimeoutMs: 0 },
      probeOnStart: false,
      nativeSyncHome: home,
      computerIpc: driver.ipc,
      computerLiveAdapterFactory,
      env: process.env,
    },
  );
  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  try {
    assert(await driver.ipc.connect(), "Computer IPC handshake failed");
    server.listen(0, ip);
    await once(server, "listening");
    const addr = server.address();
    assert(addr && typeof addr !== "string");
    if (adapters.length) await host.executors.refresh();
    const baseUrl = `http://${ip}:${addr.port}`;
    const client = createHostClient({
      baseUrl,
      token: host.token,
      retryDelaysMs: [],
    });
    const { computer } = client;
    const setup = AbortSignal.timeout(setupMs);
    const settings = await computer.getSettings(setup);
    await computer.updateSettings(
      { ...settings, live: { ...settings.live, enabled: true, aiVisionMaxFps: 15, actionSpeed: "fast" } },
      setup,
    );
    assert.equal((await computer.listTargets({ signal: setup }))[0]?.id, target.id);
    return await run({ client, driver, baseUrl });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      await host.close();
    } finally {
      await driver.close();
    }
  }
}

export function serve<T>(run: (home: string, request: T) => Promise<object>) {
  assert(
    process.send && process.env.HOME && process.env.HOME === process.env.RAMULUS_HOME,
    "Use a benchmark entry point",
  );
  const home = process.env.HOME;
  process.once("message", async (message) => {
    try {
      const report = await run(home, message as T);
      process.send?.(report);
    } catch (error) {
      console.error(error instanceof Error ? error.name : "Benchmark startup or cleanup failed");
      process.exit(1);
    }
  });
}
