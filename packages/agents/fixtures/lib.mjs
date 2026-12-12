// Shared helpers for the fake Agent CLIs used by the adapter fixture tests.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

/** Record what the adapter wrote and how the CLI was launched, for exact assertions. */
export function log(entry) {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`);
}

export function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

export function onFrames(handler) {
  log({ argv: process.argv.slice(2), cwd: process.cwd() });
  const reader = createInterface({ input: process.stdin });
  reader.on("line", (line) => {
    if (!line.trim()) return;
    const frame = JSON.parse(line);
    log({ in: frame });
    handler(frame);
  });
  reader.on("close", () => process.exit(0));
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.argv.includes("--version")) {
  process.stdout.write(`${process.env.FAKE_VERSION ?? "9.9.9"}\n`);
  process.exit(0);
}
