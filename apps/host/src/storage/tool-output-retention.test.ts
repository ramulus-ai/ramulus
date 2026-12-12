import { access, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ToolOutputStore } from "./tool-outputs.ts";

it("wakes for expiry, writers, explicit cleanup and external reconciliation", async () => {
  const data = await mkdtemp(join(tmpdir(), "tool-output-retention-"));
  const store = new ToolOutputStore(data);
  const folder = join(data, "outputs", "agent");
  const day = 86_400_000;
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await mkdir(folder);
    const touch = async (name: string, time: number) => {
      const file = join(folder, `${name}.log`);
      await writeFile(file, "sample");
      await utimes(file, new Date(time), new Date(time));
      return file;
    };
    await touch("almost", now - 7 * day + 1000);
    expect(await store.pruneScheduledOutputs()).toBe(0);
    const foreign = await touch("foreign", now - 8 * day);
    expect(await store.pruneScheduledOutputs()).toBe(0);
    now += 1100;
    expect(await store.pruneScheduledOutputs()).toBe(2);
    await expect(access(foreign)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(folder, { recursive: true });
    await touch("explicit", now - 8 * day);
    expect(await store.pruneOldOutputs()).toBe(1);
    await mkdir(folder, { recursive: true });
    await touch("external", now - 8 * day);
    now += 3_600_001;
    expect(await store.pruneScheduledOutputs()).toBe(1);
    await mkdir(folder, { recursive: true });
    await touch("expired", now - 8 * day);
    const writer = await store.openSpill("agent", "active", "live");
    const active = join(folder, "active.log");
    await utimes(active, new Date(now - 8 * day), new Date(now - 8 * day));
    expect(await store.pruneScheduledOutputs()).toBe(1);
    await access(active);
    await writer.finish();
    expect(await store.pruneScheduledOutputs()).toBe(1);
    await store.writeFullAsync("agent", "kept", "copy me");
    await touch("stale", now - 8 * day);
    expect(await store.pruneScheduledOutputs()).toBe(1);
    await touch("old", now - 8 * day);
    expect(store.copySpill("agent", "kept", "agent", "new")).toBe(true);
    expect(await store.pruneScheduledOutputs()).toBe(1);
    const routine = store.pruneOldOutputs();
    const eviction = store.pruneOldOutputs({ maxTotalBytes: 0 });
    expect(await routine).toBe(0);
    expect(await eviction).toBe(2);
  } finally {
    clock.mockRestore();
    await store.flushAll();
    await rm(data, { recursive: true, force: true });
  }
});
