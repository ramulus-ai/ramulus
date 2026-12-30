// @vitest-environment node
import { getEventListeners } from "node:events";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { fileRangeBody } from "./file-range-body.ts";

const slice = 64 * 1024;
const source = Buffer.from(Uint8Array.from({ length: slice * 3 }, (_, i) => i % 251));

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "relay-file-body-"));
  const path = join(dir, "file");
  await writeFile(path, source);
  const file = await open(path, "r");
  const read = vi.spyOn(file, "read");
  const close = vi.spyOn(file, "close");
  const stop = new AbortController();
  return {
    file,
    read,
    close,
    stop,
    async dispose() {
      if (file.fd >= 0) await file.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
it("does no speculative I/O and reads exactly the requested inclusive interval", async () => {
  const { file, read, close, stop, dispose } = await fixture();
  onTestFinished(dispose);
  const response = new Response(fileRangeBody(file, 7, slice + 13, stop.signal));
  const reader = response.body!.getReader();
  await setImmediate();
  expect(read).not.toHaveBeenCalled();
  const first = await reader.read();
  expect(first.value?.buffer.byteLength).toBe(slice);
  expect(Buffer.from(first.value!)).toEqual(source.subarray(7, 7 + slice));
  await setImmediate();
  expect(read).toHaveBeenCalledTimes(1);
  const last = await reader.read();
  expect(last.value?.buffer.byteLength).toBe(7);
  expect(Buffer.from(last.value!)).toEqual(source.subarray(7 + slice, slice + 14));
  expect((await reader.read()).done).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledOnce();
  expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
});
it.each(["abort", "cancel", "abort-pending", "cancel-pending"])("closes exactly once on %s", async (kind) => {
  const { file, read, close, stop, dispose } = await fixture();
  onTestFinished(dispose);
  const reader = fileRangeBody(file, 0, slice, stop.signal).getReader();
  const pending = kind.endsWith("pending") ? reader.read() : undefined;
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(pending ? 1 : 0);
  if (kind.startsWith("abort")) {
    stop.abort();
    await expect(pending ?? reader.read()).rejects.toMatchObject({ name: "AbortError" });
  } else {
    await reader.cancel();
    expect((await (pending ?? reader.read())).done).toBe(true);
    stop.abort();
  }
  await reader.closed.catch(() => {});
  expect(close).toHaveBeenCalledOnce();
  expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
});
it("rejects a truncated range instead of returning a successful short file", async () => {
  const { file, close, stop, dispose } = await fixture();
  onTestFinished(dispose);
  const reader = fileRangeBody(file, source.length - 1, source.length, stop.signal).getReader();
  expect((await reader.read()).value?.length).toBe(1);
  await expect(reader.read()).rejects.toThrow("File ended");
  expect(close).toHaveBeenCalledOnce();
  expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
});
