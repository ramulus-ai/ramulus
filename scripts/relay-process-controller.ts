/** Owned loopback Relay child for the regional registration and handoff checks. */
import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import type { RelayRoute } from "../apps/relay/src/service.ts";

export type RelayProcessConfig = { region: string; metered: boolean } & (
  | { id: string; route: RelayRoute }
  | { masterSecret: string }
);

export function createRelayProcess(home: string, signal: AbortSignal, config: RelayProcessConfig) {
  let port = 0;
  let child: ChildProcess | undefined;
  const running = () => child !== undefined && child.exitCode === null && child.signalCode === null;
  async function terminate(crash: boolean) {
    if (crash) assert(running(), "Expected a live Relay child before fault injection");
    if (!child || !running()) {
      child = undefined;
      return;
    }
    const task = child;
    const stopped = once(task, "exit", { signal: AbortSignal.timeout(5000) });
    const sent = task.kill(crash ? "SIGKILL" : "SIGTERM");
    const [code, cause] = await stopped.catch((error: unknown) => {
      throw new Error(crash ? "Relay child exit not confirmed during fault injection" : "Relay child shutdown failed", {
        cause: error,
      });
    });
    child = undefined;
    if (crash) {
      assert(sent);
      // Windows emulates SIGKILL with TerminateProcess and can return an exit code.
      if (process.platform === "win32") assert(cause === "SIGKILL" || code !== 0);
      else assert.equal(cause, "SIGKILL");
    }
  }
  return {
    get url() {
      assert(port);
      return `ws://127.0.0.1:${port}`;
    },
    get listening() {
      return !!port && running() && !!child?.connected;
    },
    async up() {
      assert(!child);
      signal.throwIfAborted();
      child = fork(new URL("./relay-process-fixture.ts", import.meta.url), [], {
        env: { HOME: home, PATH: process.env.PATH, TMPDIR: home },
        execArgv: [],
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      const ready = once(child, "message", { signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) });
      child.send({ ...config, port });
      const [result] = await ready.catch((error: unknown) => {
        throw new Error(port ? "Replacement Relay failed to report readiness" : "Relay failed to report readiness", {
          cause: error,
        });
      });
      assert(Number.isInteger(result.port) && result.port > 0);
      if (port) assert.equal(result.port, port);
      port = result.port;
    },
    setMetered(value: boolean) {
      assert(child?.connected);
      child.send(value);
    },
    stop: () => terminate(false),
    crash: () => terminate(true),
  };
}
