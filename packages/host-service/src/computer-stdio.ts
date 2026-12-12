import { createInterface } from "node:readline";
import type { Readable } from "node:stream";

const duplicateStartWarningMs = 10_000;
const normalShutdownMessages = new Set([
  "Ramulus Computer daemon shutting down.",
  "Ramulus Computer received termination signal; shutting down cleanly.",
  "Ramulus Computer embedded host closed its lifetime pipe; shutting down.",
]);

/** Reuse the forwarder across child processes owned by the same controller. */
export function createComputerWarningForwarder(prefix: string): (stderr: Readable | null) => void {
  let lastStartWarning: { line: string; at: number } | undefined;
  return (stderr) => {
    if (!stderr) return;
    const lines = createInterface({ input: stderr, crlfDelay: Infinity });
    lines.on("line", (message) => {
      const line = message.trim();
      if (line.startsWith("Ramulus Computer daemon listening on ")) {
        lastStartWarning = undefined;
        return;
      }
      if (!line || normalShutdownMessages.has(line)) return;
      if (line.startsWith("ramulus-computer serve error:")) {
        const now = Date.now();
        if (lastStartWarning?.line === line && now - lastStartWarning.at < duplicateStartWarningMs) return;
        lastStartWarning = { line, at: now };
      }
      console.warn(`${prefix} ${line}`);
    });
  };
}
