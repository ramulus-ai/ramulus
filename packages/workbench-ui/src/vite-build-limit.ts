import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Plugin } from "vite";

type Pressure = "normal" | "warning" | "critical" | "unknown";
type TryLease = (name: string) => (() => void) | undefined;

function macMemoryPressure(): Promise<Pressure> {
  return new Promise((resolve) => {
    execFile("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { timeout: 1000 }, (error, stdout) => {
      // XNU reports the dispatch memory-pressure flags, including urgent as warning.
      const levels: Record<string, Pressure> = { "1": "normal", "2": "warning", "4": "critical" };
      resolve(error ? "unknown" : (levels[stdout.trim()] ?? "unknown"));
    });
  });
}

function claimSlot(directory: string, slots: number, pressure: Pressure, tryLease: TryLease) {
  if (pressure === "critical") return;
  if (pressure === "normal") {
    for (let slot = 1; slot <= slots; slot++) {
      const release = tryLease(slot === 1 ? "frontend.lease" : `frontend-${slot}.lease`);
      if (release) return release;
    }
    return;
  }
  // Slot one may be free while another slot still has a running build.
  // Hold it while probing existing secondary leases, then keep only slot one.
  const first = tryLease("frontend.lease");
  if (!first) return;
  const probes = [first];
  try {
    for (const name of readdirSync(directory)) {
      if (!/^frontend-\d+\.lease$/.test(name)) continue;
      const release = tryLease(name);
      if (!release) return;
      probes.push(release);
    }
    return probes.shift();
  } finally {
    for (const release of probes) release();
  }
}

function configuredSlots(path: string): number {
  let value: string;
  try {
    value = readFileSync(path, "utf8").trim();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0;
    throw error;
  }
  if (value === "") return 1;
  const slots = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(slots)) {
    throw new Error(`Expected a positive integer in ${path}`);
  }
  return slots;
}

export function workbenchBuildLimit(): Plugin {
  const directory = join(homedir(), ".config", "ramulus-build");
  return {
    name: "ramulus-build-limit",
    apply: "build",
    enforce: "pre",
    applyToEnvironment(environment) {
      const slots = configuredSlots(join(directory, "serialize"));
      if (slots === 0) return false;
      const adaptive = process.platform === "darwin" && existsSync(join(directory, "memory-pressure"));
      const stopped = new AbortController();
      let release: (() => void) | undefined;
      function finish() {
        release?.();
        release = undefined;
      }
      return {
        name: "ramulus-build-lease",
        buildStart: {
          order: "pre",
          sequential: true,
          async handler() {
            const { acquireServiceLease } = await import("@ramulus/host-service/runtime");
            const tryLease: TryLease = (name) => {
              try {
                return acquireServiceLease(join(directory, name), "Ramulus frontend build");
              } catch (error) {
                const cause = error instanceof Error ? error.cause : undefined;
                if (!(cause instanceof Error && "errcode" in cause && cause.errcode === 5)) throw error;
              }
            };
            let previousPressure: Pressure | undefined;
            for (;;) {
              const pressure = adaptive ? await macMemoryPressure() : "normal";
              stopped.signal.throwIfAborted();
              if (pressure === "unknown" && previousPressure !== pressure) {
                environment.logger.warn("macOS memory pressure is unavailable. Allowing one frontend build at a time.");
              }
              release = claimSlot(directory, slots, pressure, tryLease);
              if (release) return;
              if (previousPressure !== pressure) {
                const reason = pressure === "normal" ? `limit ${slots}` : `memory pressure: ${pressure}`;
                environment.logger.info(`Waiting for a Ramulus frontend build slot (${reason})…`);
              }
              previousPressure = pressure;
              await delay(adaptive ? 2000 : 500, undefined, { signal: stopped.signal });
            }
          },
        },
        // A watcher stays alive between builds, including after output errors.
        generateBundle: {
          order: "post",
          handler() {
            if (this.meta.watchMode) finish();
          },
        },
        renderError: finish,
        closeBundle: finish,
        closeWatcher() {
          stopped.abort();
          finish();
        },
      } satisfies Plugin;
    },
  };
}
