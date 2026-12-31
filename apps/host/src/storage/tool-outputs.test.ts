import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolOutputChunk } from "@ramulus/core";
import { beforeEach, expect, it } from "vitest";
import { readInlineToolOutput, ToolOutputStore } from "./tool-outputs.ts";

let store: ToolOutputStore;
beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "tool-output-pages-"));
  store = new ToolOutputStore(dir);
  return async () => {
    await store.flushAll();
    await rm(dir, { recursive: true, force: true });
  };
});

it.each(["x", "é", "中", "😀"])("round-trips %s at every split of a 64 KiB page", async (character) => {
  const limit = 65_536;
  for (let split = 0; split < Buffer.byteLength(character); split++) {
    const prefix = "a".repeat(limit - split);
    const suffix = `${character}XYZ`;
    const source = prefix + suffix;
    const totalBytes = Buffer.byteLength(source);
    await store.writeFullAsync("agent", "tool", source);
    for (const read of [
      (offset: number) => store.readPageAsync("agent", "tool", offset, limit),
      (offset: number) => store.readPageAsync("agent", "missing", offset, limit, source),
      (offset: number) => readInlineToolOutput("tool", source, offset, limit),
    ]) {
      // Exercise the public decoder used by the SDK as well as the Host reader.
      const first = ToolOutputChunk.parse(await read(0));
      expect(first).toMatchObject({ offset: 0, nextOffset: prefix.length, totalBytes, hasMore: true });
      expect(first.text).toBe(prefix);
      const second = ToolOutputChunk.parse(await read(first.nextOffset!));
      expect(second).toMatchObject({ offset: prefix.length, nextOffset: totalBytes, totalBytes, hasMore: false });
      expect(second.text).toBe(suffix);
      expect(first.text + second.text).toBe(source);
    }
  }
});

it("advances by source bytes even with tiny limits, mid-character offsets and a partial final character", async () => {
  const source = "\uFEFF😀🌲é中\uFFFDZ";
  await store.writeFullAsync("agent", "tool", source);
  let offset = 0;
  for (const character of source) {
    const page = await store.readPageAsync("agent", "tool", offset, 1);
    expect(page.text).toBe(character);
    offset += Buffer.byteLength(character);
    expect(page.nextOffset).toBe(offset);
    expect(page.hasMore).toBe(offset < Buffer.byteLength(source));
  }
  expect(await store.readPageAsync("agent", "tool", 4, 1)).toMatchObject({
    offset: 4,
    nextOffset: 11,
    text: "🌲",
    hasMore: true,
  });
  expect(await store.readPageAsync("agent", "tool", offset + 1, 1)).toMatchObject({
    text: "",
    totalBytes: offset,
    hasMore: false,
  });
  const capped = Buffer.from("ok😀").subarray(0, 5);
  await store.openSpill("agent", "capped", capped);
  expect(await store.readPageAsync("agent", "capped", 0, 65_536)).toMatchObject({
    text: "ok",
    nextOffset: capped.length,
    hasMore: false,
  });
});
