/** Shared trial process for synthetic downloads and disposable workspaces.
 * Pairing material stays on the trial's private IPC channel. */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { HostInvitation } from "../packages/core/src/index.ts";
import { egressMode, type RelayHostConnector, startRelayHost } from "../packages/relay-transport/src/index.ts";

type Config = {
  mode: string;
  hostId: string;
  privateKey: string;
  relayUrl: string;
  registrationToken: string;
  metered: boolean;
  payload: Buffer;
};
export type WorkspaceConfig = Omit<Config, "privateKey" | "payload" | "metered"> & {
  accessToken: string;
  clients: number;
  bytes: number;
};
export type WorkspaceReady = { workspaceId: string; invitations: HostInvitation[] };
type Step = "begin" | "active" | "idle";
type Sample = {
  phase: Step;
  ms: number;
  cpuMs: number;
  threadCpuMs: number;
  rss: number;
  heapUsed: number;
  external: number;
  queries: number;
  pulls: number | null;
  fileResponses?: number;
  grantResponses?: number;
  bodyBytes: number;
  egress: ReturnType<NonNullable<RelayHostConnector["egressStats"]>>;
};
async function synthetic(config: Config) {
  assert(process.send && process.connected);
  const { payload } = config;
  let queries = 0,
    pulls = 0,
    bodyBytes = 0;
  const host = startRelayHost({
    hostId: config.hostId,
    privateKey: config.privateKey,
    relayUrl: config.relayUrl,
    registrationToken: config.registrationToken,
    egressMode: egressMode(config.mode),
    allowSmallUploadCredits: () => !config.metered,
    fetch(request) {
      queries++;
      assert(request.method === "GET");
      const path = new URL(request.url).pathname;
      if (path === "/api/test" || path === "/api/host/identity") return new Response("ok");
      assert(path === "/api/workspaces/lab/file-preview");
      let offset = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          pulls++;
          if (offset === payload.byteLength) {
            c.close();
            return;
          }
          const next = Uint8Array.from(payload.subarray(offset, offset + 65536));
          offset += next.byteLength;
          bodyBytes += next.byteLength;
          c.enqueue(next);
        },
      });
      return new Response(body, {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(payload.byteLength),
          "x-ramulus-relay-metered": config.metered ? "1" : "0",
        },
      });
    },
  });

  const signal = AbortSignal.timeout(10000);
  while (!host.connected) await sleep(10, undefined, { signal });
  return {
    connector: host,
    sample() {
      const sample = { queries, pulls, bodyBytes };
      queries = pulls = bodyBytes = 0;
      return sample;
    },
    close: () => host.close(),
    ready: "ready" as const,
  };
}

async function serve() {
  const [init] = (await once(process, "message")) as [Config | "workspace"];
  if (init !== "workspace") return synthetic(init);
  const { createWorkspaceFixture } = await import("./relay-workspace-fixture.ts");
  const fixture = createWorkspaceFixture();
  try {
    const next = once(process, "message", { signal: AbortSignal.timeout(15000) });
    process.send?.(fixture.id);
    const [config] = (await next) as [WorkspaceConfig];
    const registration = await fixture.start(config);
    return { ...registration, sample: fixture.sample, close: fixture.close };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

if (import.meta.main) {
  assert(process.send && process.connected);
  const lost = () => process.exit(1);
  process.once("disconnect", lost);
  const source = await serve();
  process.off("disconnect", lost);
  process.once("disconnect", () => void source.close());
  const { connector } = source;
  let start = performance.now();
  let cpu = process.cpuUsage();
  let thread = process.threadCpuUsage();
  process.on("message", (phase: unknown) => {
    assert(phase === "begin" || phase === "active" || phase === "idle");
    assert(connector.connected && process.send);
    const ms = performance.now() - start;
    const { system, user } = process.cpuUsage(cpu);
    const main = process.threadCpuUsage(thread);
    const { rss, heapUsed, external } = process.memoryUsage();
    const sample: Sample = {
      phase,
      ms,
      cpuMs: (system + user) / 1000,
      threadCpuMs: (main.system + main.user) / 1000,
      rss,
      heapUsed,
      external,
      ...source.sample(),
      egress: connector.egressStats?.() ?? null,
    };
    start = performance.now();
    cpu = process.cpuUsage();
    thread = process.threadCpuUsage();
    process.send(sample);
  });
  process.send(source.ready);
}

function launch(home?: string) {
  const child = fork(new URL(import.meta.url), [], {
    ...(home ? { cwd: home } : {}),
    env: { HOME: home ?? process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
    execArgv: [],
    serialization: "advanced",
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const disconnected = new AbortController();
  const exit = once(child, "exit").then(([code, signal]) => {
    disconnected.abort();
    return { code, signal };
  });
  void exit.catch(() => disconnected.abort());
  const exchange = async (message: Config | WorkspaceConfig | Step | "workspace", timeout: number) => {
    const deadline = AbortSignal.timeout(timeout);
    const signal = AbortSignal.any([disconnected.signal, deadline]);
    const phase = typeof message === "string" ? message : "connect";
    try {
      signal.throwIfAborted();
      const reply = once(child, "message", { signal });
      child.send(message);
      const [value] = await reply;
      return value;
    } catch (error) {
      // Only report the protocol stage. A connect message contains credentials.
      if (deadline.aborted && signal.reason === deadline.reason)
        throw new Error(`Isolated test Host timed out during ${phase} after ${timeout} ms`, { cause: error });
      if (disconnected.signal.aborted)
        throw new Error(`Isolated test Host disconnected during ${phase}`, { cause: error });
      throw error;
    }
  };
  const stop = async () => {
    if (child.connected) child.disconnect();
    let forced = false;
    const timer = setTimeout(() => {
      forced = child.kill("SIGKILL");
    }, 4000).unref();
    try {
      const { code, signal } = await exit;
      if (code !== 0) {
        const status = code === null ? `signal ${signal}` : `code ${code}`;
        throw new Error(`Isolated test Host exited with ${status}${forced ? " after a shutdown timeout" : ""}`);
      }
    } finally {
      clearTimeout(timer);
    }
  };
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= stop());
  return {
    close,
    async identity() {
      const id = await exchange("workspace", 20000);
      assert(typeof id === "string" && id.length > 0);
      return id;
    },
    async connect(config: Config | WorkspaceConfig) {
      assert(config.mode !== "rust" && config.mode !== "known");
      const ready = (await exchange(config, 15000)) as "ready" | WorkspaceReady;
      if ("clients" in config)
        assert(ready !== "ready" && ready.invitations?.length === config.clients && ready.workspaceId);
      else assert(ready === "ready");
      return {
        connected: true,
        close,
        workspace: ready === "ready" ? null : ready,
        async sample(phase: Step) {
          const result = (await exchange(phase, 3000)) as Sample;
          assert(result?.phase === phase);
          return result;
        },
      };
    },
  };
}

// Disconnecting before registration deliberately stops the child with code 1.
// Preserve the initiating failure as well as any independent shutdown error.
async function closeAfterFailure(close: () => Promise<void>, error: unknown): Promise<never> {
  try {
    await close();
  } catch (cleanup) {
    if (cleanup !== error) throw new AggregateError([error, cleanup], "Relay trial and Host shutdown failed");
  }
  throw error;
}

export async function isolatedOutlet(config: Config) {
  const trial = launch();
  try {
    return await trial.connect(config);
  } catch (error) {
    return closeAfterFailure(trial.close, error);
  }
}

export type WorkspaceOutlet = {
  hostId: string;
  connect: (config: WorkspaceConfig) => ReturnType<typeof isolatedOutlet>;
};
export async function withWorkspaceOutlet<T>(payload: Buffer, run: (fixture: WorkspaceOutlet) => Promise<T>) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-workspace-")));
  try {
    // Keep the reference body in the verifier. Passing a second copy to
    // the Host would inflate its retained memory for the entire trial.
    const folder = join(home, "files");
    mkdirSync(folder);
    writeFileSync(join(folder, "shared.bin"), payload, { flag: "wx" });
    const child = launch(home);
    let result: T;
    try {
      result = await run({ hostId: await child.identity(), connect: child.connect });
    } catch (error) {
      return await closeAfterFailure(child.close, error);
    }
    await child.close();
    return result;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
