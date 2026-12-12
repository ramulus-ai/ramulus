// Full-stack development launcher: runs two-tier hot-reloading Host (`apps/host/src/dev.ts`)
// together with Desktop (`@ramulus/desktop dev`) or Web/H5 (`@ramulus/web dev`).
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostDevEntry = resolve(repoRoot, "apps/host/src/dev.ts");
const cliEntry = resolve(repoRoot, "apps/cli/src/main.ts");

const args = process.argv.slice(2);
const webMode = args.includes("--web");
const deferBusy = args.includes("--defer-busy");
const takeover = args.includes("--takeover");

function readFlag(name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for --${name}`);
  return value;
}

const listen = (readFlag("listen") ?? process.env.RAMULUS_HOST_LISTEN ?? "127.0.0.1").trim();
const existingUrl = process.env.RAMULUS_HOST_URL ? new URL(process.env.RAMULUS_HOST_URL) : null;
const port = Number(readFlag("port") ?? process.env.RAMULUS_HOST_PORT ?? existingUrl?.port ?? "4317");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`Invalid Host port: ${port}`);
}
const connectHost = listen === "0.0.0.0" || listen === "localhost" ? "127.0.0.1" : listen === "::" ? "::1" : listen;
const hostUrl =
  existingUrl && !readFlag("port") && !readFlag("listen")
    ? existingUrl.origin
    : `http://${connectHost.includes(":") ? `[${connectHost}]` : connectHost}:${port}`;

const sharedEnv: NodeJS.ProcessEnv = {
  ...process.env,
  RAMULUS_HOST_URL: hostUrl,
  RAMULUS_HOST_LISTEN: listen,
  RAMULUS_HOST_PORT: String(port),
};

function portListening(host: string, targetPort: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection({ host, port: targetPort });
    const finish = (open: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      done(open);
    };
    socket.setTimeout(300, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function runCliJson<T>(cliArgs: string[]): T {
  const result = spawnSync(process.execPath, [cliEntry, ...cliArgs, "--json"], {
    cwd: repoRoot,
    env: sharedEnv,
    encoding: "utf8",
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `CLI exited ${result.status}`).trim());
  }
  return JSON.parse(result.stdout) as T;
}

async function tryTakeoverManagedHost(): Promise<boolean> {
  const status = runCliJson<{
    state: string;
    instance: { id: string; managed: boolean } | null;
    actions: string[];
  }>(["host", "status"]);
  if (status.state !== "running" || !status.instance?.managed || !status.actions.includes("stop")) {
    console.error(
      `[dev:all] Cannot take over ${hostUrl}: instance is not a stoppable managed Host (state=${status.state}, managed=${String(status.instance?.managed ?? false)}).`,
    );
    return false;
  }
  const review = runCliJson<{
    id: string;
    impact: { activeAgents: number | null; pendingAgents: number | null };
  }>(["host", "review", "stop"]);
  if ((review.impact.activeAgents ?? 0) > 0 || (review.impact.pendingAgents ?? 0) > 0) {
    console.error(
      `[dev:all] Refusing --takeover: managed Host has ${review.impact.activeAgents ?? 0} active and ${review.impact.pendingAgents ?? 0} pending Agent(s). Stop it explicitly in Settings first.`,
    );
    return false;
  }
  console.log(`[dev:all] Stopping idle managed Host (${status.instance.id}) before launching hot-reload Host…`);
  const op = runCliJson<{ id: string; outcome: string; settled: boolean }>(["host", "apply", review.id]);
  const deadline = Date.now() + 15_000;
  let current = op;
  while (!current.settled && Date.now() < deadline) {
    await delay(100);
    current = runCliJson<{ id: string; outcome: string; settled: boolean }>(["host", "original", op.id]);
  }
  if (current.outcome !== "complete") {
    console.error(`[dev:all] Managed Host stop did not complete (outcome=${current.outcome}).`);
    return false;
  }
  return true;
}

const children: ChildProcess[] = [];
let shuttingDown = false;

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const exits = children.map((proc) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
    return new Promise<void>((resolveExit) => {
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }, 6_000);
      proc.once("exit", () => {
        clearTimeout(killTimer);
        resolveExit();
      });
      proc.kill("SIGTERM");
    });
  });
  await Promise.allSettled(exits);
  process.exit(code);
}

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));

let alreadyRunning = await portListening(connectHost, port);
if (alreadyRunning && takeover) {
  const stopped = await tryTakeoverManagedHost();
  if (stopped) alreadyRunning = await portListening(connectHost, port);
}

let hostProc: ChildProcess | null = null;
if (alreadyRunning) {
  console.log(
    `[dev:all] Existing Host already listening at ${hostUrl} — connecting directly. Pass --takeover to replace an idle managed Host with full L1+L2 hot reload.`,
  );
} else {
  const hostArgs = [hostDevEntry, "--listen", listen, "--port", String(port), ...(deferBusy ? ["--defer-busy"] : [])];
  hostProc = spawn(process.execPath, hostArgs, {
    cwd: repoRoot,
    env: sharedEnv,
    stdio: ["inherit", "inherit", "inherit"],
  });
  children.push(hostProc);
  hostProc.once("exit", (code) => {
    if (!shuttingDown) void shutdown(code ?? 0);
  });

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (shuttingDown || hostProc.exitCode !== null) break;
    if (await portListening(connectHost, port)) break;
    await delay(50);
  }
}

if (!shuttingDown) {
  const filter = webMode ? "@ramulus/web" : "@ramulus/desktop";
  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const clientProc = spawn(pnpmCmd, ["--filter", filter, "dev"], {
    cwd: repoRoot,
    env: sharedEnv,
    stdio: [hostProc ? "ignore" : "inherit", "inherit", "inherit"],
  });
  children.push(clientProc);
  clientProc.once("exit", (code) => {
    if (!shuttingDown) void shutdown(code ?? 0);
  });
}
