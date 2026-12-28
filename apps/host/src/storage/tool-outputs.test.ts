import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { INLINE_TOOL_OUTPUT_MAX_BYTES, ToolOutputSpill, ToolOutputStore, truncateToolOutput } from "./tool-outputs.ts";

it("preserves split surrogate pairs across spill frames and live reads without a final rewrite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tool-output-frames-"));
  const store = new ToolOutputStore(dir);
  try {
    const prefix = "x".repeat(INLINE_TOOL_OUTPUT_MAX_BYTES + 1);
    const spill = await store.openSpill("agent", "item", `${prefix}\ud83c`);
    // Reading an active spill flushes only complete characters.
    expect(await store.readPageAsync("agent", "item", prefix.length - 1, 8)).toMatchObject({
      text: "x",
      totalBytes: prefix.length,
    });
    await spill.append("");
    await spill.append("\udf31界\ud83d");
    await store.flushItem("agent", "item");
    const full = `${prefix}🌱界🚀!`;
    const bytes = Buffer.byteLength(full);
    expect(await spill.append("\ude80!")).toBe(bytes);
    // tool.done with output: null snapshots both fields before finish().
    expect(spill.totalBytes).toBe(bytes);
    expect(spill.preview()).toBe(truncateToolOutput(full).preview);
    await spill.finish();
    expect(spill.spilledBytes).toBe(bytes);
    expect(await readFile(join(dir, "outputs", "agent", "item.log"), "utf8")).toBe(full);
    expect(await store.readPageAsync("agent", "item", prefix.length, 1)).toMatchObject({
      text: "🌱",
      totalBytes: bytes,
      hasMore: true,
    });
  } finally {
    await store.flushAll();
    await rm(dir, { recursive: true, force: true });
  }
});

it("settles unmatched surrogates once at a non-matching frame, a byte buffer or end of stream", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tool-output-unpaired-"));
  const store = new ToolOutputStore(dir);
  try {
    const prefix = `${"a".repeat(65535)}🌱`;
    const spill = await store.openSpill("agent", "item", `${prefix}\ud800`);
    await spill.append("b\ud800");
    await spill.append(Buffer.from("c"));
    await spill.append("\udc00\ud800");
    const expected = `${prefix}�b�c��`;
    const bytes = Buffer.byteLength(expected);
    const preview = truncateToolOutput(expected).preview;
    expect(spill.preview()).toBe(preview);
    expect(spill.totalBytes).toBe(bytes);
    await Promise.all([spill.finish(), spill.finish()]);
    expect(spill.totalBytes).toBe(bytes);
    expect(spill.spilledBytes).toBe(bytes);
    expect(spill.preview()).toBe(preview);
    expect(await readFile(join(dir, "outputs", "agent", "item.log"), "utf8")).toBe(expected);
  } finally {
    await store.flushAll();
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps split pairs intact in preview-only spills", async () => {
  const spill = new ToolOutputSpill(null);
  const prefix = "x".repeat(INLINE_TOOL_OUTPUT_MAX_BYTES + 1);
  await spill.append(prefix);
  await spill.append("\ud83c");
  await spill.append(Buffer.alloc(0));
  expect(await spill.append("\udf31")).toBe(prefix.length + 4);
  await spill.finish();
  expect(spill.preview()).toBe(truncateToolOutput(`${prefix}🌱`).preview);
  expect(spill.spilledBytes).toBe(0);
});
