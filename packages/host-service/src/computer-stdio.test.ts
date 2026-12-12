import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { createComputerWarningForwarder } from "./computer-stdio.ts";

it("forwards diagnostics alongside routine daemon lifecycle messages across chunk boundaries", async () => {
  const stderr = new PassThrough();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    createComputerWarningForwarder("[computer]")(stderr);
    const end = once(stderr, "end");
    stderr.write("Ramulus Computer daemon lis");
    stderr.write("tening on /tmp/control.sock (media: /tmp/media.sock)\r\nPermission denied\n");
    stderr.write("Ramulus Computer daemon shutting down.\n\n");
    stderr.end("Failed to close the media socket");
    await end;

    expect(warn.mock.calls).toEqual([
      ["[computer] Permission denied"],
      ["[computer] Failed to close the media socket"],
    ]);
  } finally {
    warn.mockRestore();
  }
});

it("reports repeated startup failures once per window and resets after readiness", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  try {
    const forwardWarnings = createComputerWarningForwarder("[computer]");
    async function run(...lines: string[]) {
      const stderr = Readable.from(lines.map((line) => `${line}\n`));
      forwardWarnings(stderr);
      await once(stderr, "end");
    }

    const failure = "ramulus-computer serve error: permission denied";
    const differentFailure = "ramulus-computer serve error: address already in use";
    await run(failure);
    await run(failure);
    expect(warn).toHaveBeenCalledExactlyOnceWith(`[computer] ${failure}`);

    await run(differentFailure);
    expect(warn).toHaveBeenLastCalledWith(`[computer] ${differentFailure}`);
    now.mockReturnValue(11_001);
    await run(differentFailure);
    await run("Ramulus Computer daemon listening on /tmp/control.sock", differentFailure);
    expect(warn).toHaveBeenCalledTimes(4);
  } finally {
    now.mockRestore();
    warn.mockRestore();
  }
});
