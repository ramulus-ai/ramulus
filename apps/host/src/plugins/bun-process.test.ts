import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BunProcess } from "./bun-process.ts";

it("settles the init request when stdin reports an asynchronous pipe error", async () => {
  const root = mkdtempSync(join(tmpdir(), "bun-process-pipe-"));
  const onClose = vi.fn();
  const process = new BunProcess({ binary: "/usr/bin/true", version: "1.4.2", root }, onClose);
  try {
    await expect(process.ready).rejects.toThrow();
    await process.exited;
    expect(process.stopped).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    process.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);
